import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../config/env";
import { AppError } from "../middleware/errorHandler";

const MAX_AVATAR_BYTES = 1_048_576; // 1 MiB decoded image limit
const SIGNED_URL_EXPIRES_SECONDS = 7 * 24 * 60 * 60; // 7 days (SigV4 max)
const PRODUCT_URL_CACHE_MS = 24 * 60 * 60 * 1000; // Reuse signed URL for 1 day (6+ days validity left)

let cachedClient: S3Client | null = null;
let cachedRegion = "";
const signedProductUrlCache = new Map<
  string,
  { url: string; refreshAtMs: number }
>();

function getMediaBucket(): string {
  return (process.env.MEDIA_S3_BUCKET ?? env.MEDIA_S3_BUCKET ?? "").trim();
}

function getMediaPublicBaseUrl(): string {
  return (process.env.MEDIA_PUBLIC_BASE_URL ?? env.MEDIA_PUBLIC_BASE_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
}

function getS3Client(): S3Client {
  const region = (process.env.AWS_REGION ?? env.AWS_REGION).trim() || "ap-south-1";
  if (!cachedClient || cachedRegion !== region) {
    cachedClient = new S3Client({ region });
    cachedRegion = region;
  }
  return cachedClient;
}

const MIME_TO_EXT: Record<string, { contentType: string; ext: string }> = {
  "image/jpeg": { contentType: "image/jpeg", ext: "jpg" },
  "image/jpg": { contentType: "image/jpeg", ext: "jpg" },
  "image/png": { contentType: "image/png", ext: "png" },
  "image/webp": { contentType: "image/webp", ext: "webp" },
};

function matchesImageMagicBytes(buf: Buffer, contentType: string): boolean {
  if (contentType === "image/jpeg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (contentType === "image/png") {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (contentType === "image/webp") {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

export function parseImageDataUri(dataUri: string): {
  buffer: Buffer;
  contentType: string;
  ext: string;
} {
  const match = dataUri
    .trim()
    .match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) {
    throw new AppError(
      "Profile photo must be a valid JPEG, PNG, or WebP image.",
      400,
      "INVALID_IMAGE",
    );
  }

  const mimeMeta = MIME_TO_EXT[match[1].toLowerCase()];
  const buffer = Buffer.from(match[2], "base64");
  if (!mimeMeta || buffer.length === 0) {
    throw new AppError("Uploaded image data is empty or invalid.", 400, "INVALID_IMAGE");
  }
  if (buffer.length > MAX_AVATAR_BYTES) {
    throw new AppError(
      "Profile photo must be 1 MB or smaller.",
      400,
      "IMAGE_TOO_LARGE",
    );
  }
  if (!matchesImageMagicBytes(buffer, mimeMeta.contentType)) {
    throw new AppError(
      "Uploaded image content does not match the image format.",
      400,
      "INVALID_IMAGE",
    );
  }

  return {
    buffer,
    contentType: mimeMeta.contentType,
    ext: mimeMeta.ext,
  };
}

export const mediaService = {
  isEnabled(): boolean {
    return getMediaBucket().length > 0;
  },

  async signAvatarUrl(key: string): Promise<string> {
    const bucket = getMediaBucket();
    if (!bucket || !key.startsWith("avatars/")) {
      return "";
    }
    return getSignedUrl(
      getS3Client(),
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { expiresIn: SIGNED_URL_EXPIRES_SECONDS },
    );
  },

  async uploadAvatarImage(params: {
    uid: string;
    imageDataUri: string;
    previousKey?: string | null;
  }): Promise<{ key: string; url: string }> {
    const bucket = getMediaBucket();
    if (!bucket) {
      throw new AppError(
        "Media storage is not configured on this server.",
        503,
        "MEDIA_STORAGE_UNAVAILABLE",
      );
    }

    const { buffer, contentType, ext } = parseImageDataUri(params.imageDataUri);
    const key = `avatars/${params.uid}/${randomUUID()}.${ext}`;

    await getS3Client().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        ServerSideEncryption: "AES256",
        CacheControl: "private, max-age=604800",
      }),
    );

    if (params.previousKey && params.previousKey !== key) {
      await this.deleteAvatarImage(params.previousKey);
    }

    const url = await this.signAvatarUrl(key);
    return { key, url };
  },

  async deleteAvatarImage(key?: string | null): Promise<void> {
    const bucket = getMediaBucket();
    if (!bucket || !key || !key.startsWith("avatars/")) {
      return;
    }
    try {
      await getS3Client().send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
      );
    } catch (error) {
      console.warn(
        "[MediaService] Failed to delete avatar object from S3:",
        error instanceof Error ? error.message : String(error),
      );
    }
  },

  async uploadProductImage(imageDataUri: string): Promise<{
    key: string;
    url: string;
    previewUrl: string;
  }> {
    const bucket = getMediaBucket();
    if (!bucket) {
      throw new AppError(
        "Media storage is not configured on this server. Paste an image URL instead.",
        503,
        "MEDIA_STORAGE_UNAVAILABLE",
      );
    }

    const { buffer, contentType, ext } = parseImageDataUri(imageDataUri);
    const region = (process.env.AWS_REGION ?? env.AWS_REGION).trim() || "ap-south-1";
    const key = `products/${randomUUID()}.${ext}`;

    await getS3Client().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        ServerSideEncryption: "AES256",
        CacheControl: "public, max-age=31536000, immutable",
      }),
    );

    const publicBase = getMediaPublicBaseUrl();
    const publicUrl = publicBase
      ? `${publicBase}/${key}`
      : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
    const previewUrl = publicBase
      ? publicUrl
      : await getSignedUrl(
          getS3Client(),
          new GetObjectCommand({ Bucket: bucket, Key: key }),
          { expiresIn: SIGNED_URL_EXPIRES_SECONDS },
        );

    return { key, url: publicUrl, previewUrl };
  },

  isSignedUrlForKey(url: string, key?: string | null): boolean {
    const bucket = getMediaBucket();
    if (!bucket || !key || !url) return false;
    try {
      const parsed = new URL(url);
      return (
        parsed.protocol === "https:" &&
        parsed.hostname.includes(bucket) &&
        (parsed.pathname === `/${key}` || parsed.pathname.endsWith(`/${key}`))
      );
    } catch {
      return false;
    }
  },

  extractProductImageKey(value?: string | null): string | null {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("products/") && !trimmed.includes("..")) {
      return trimmed.split(/[?#]/)[0];
    }
    const bucket = getMediaBucket();
    if (!bucket) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") return null;
      const expectedHosts = new Set([
        `${bucket}.s3.amazonaws.com`,
        `${bucket}.s3.${(process.env.AWS_REGION ?? env.AWS_REGION).trim() || "ap-south-1"}.amazonaws.com`,
      ]);
      const publicBase = getMediaPublicBaseUrl();
      if (publicBase) {
        try {
          expectedHosts.add(new URL(publicBase).hostname);
        } catch {
          // ignore malformed optional public base
        }
      }
      if (!expectedHosts.has(parsed.hostname)) return null;
      const key = parsed.pathname.replace(/^\/+/, "");
      if (!key.startsWith("products/") || key.includes("..")) return null;
      return key;
    } catch {
      return null;
    }
  },

  normalizeProductImageForStorage(value: string): string {
    const key = this.extractProductImageKey(value);
    const bucket = getMediaBucket();
    if (!key || !bucket) return value;
    const region = (process.env.AWS_REGION ?? env.AWS_REGION).trim() || "ap-south-1";
    const publicBase = getMediaPublicBaseUrl();
    return publicBase
      ? `${publicBase}/${key}`
      : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
  },

  async signProductImageUrl(value?: string | null): Promise<string> {
    const raw = value?.trim() ?? "";
    if (!raw) return raw;
    const key = this.extractProductImageKey(raw);
    const bucket = getMediaBucket();
    if (!bucket || !key) return raw;
    const publicBase = getMediaPublicBaseUrl();
    if (publicBase) return `${publicBase}/${key}`;
    const cacheKey = `${bucket}:${key}`;
    const cached = signedProductUrlCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.refreshAtMs > now) {
      return cached.url;
    }
    const url = await getSignedUrl(
      getS3Client(),
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { expiresIn: SIGNED_URL_EXPIRES_SECONDS },
    );
    signedProductUrlCache.set(cacheKey, {
      url,
      refreshAtMs: now + PRODUCT_URL_CACHE_MS,
    });
    return url;
  },

  async resolveProductImages<
    T extends { mainImage: string; additionalImages?: string[] },
  >(product: T): Promise<T> {
    const [mainImage, additionalImages] = await Promise.all([
      this.signProductImageUrl(product.mainImage),
      product.additionalImages?.length
        ? Promise.all(
            product.additionalImages.map((img) =>
              this.signProductImageUrl(img),
            ),
          )
        : Promise.resolve(product.additionalImages),
    ]);
    return {
      ...product,
      mainImage,
      ...(additionalImages !== undefined ? { additionalImages } : {}),
    };
  },
};
