# Permanent Google and phone account linking

The original phone customer UID remains the owner of the profile, address, orders,
subscriptions and payments. Linking records an internal `users.linkedToUid` alias
on the incomplete Google identity. Firebase token authentication resolves that
alias before authorization and bootstrap. Backend sessions also resolve aliases.
Public profiles never expose the alias and customer lists exclude alias records.

`POST /api/auth/link/send-otp` requires a verified Firebase Google session and the
existing phone account password. It sends a WhatsApp challenge with purpose
`link_phone`, bound to both customer UIDs and a challenge ID. It has the existing
OTP limits plus password-attempt limits by source account/phone and network.

`POST /api/auth/link/phone` requires the same Google identity, phone, password,
challenge ID and OTP. A MongoDB transaction checks ownership and the password
again, consumes the unexpired challenge once, saves the alias, adds the Google
provider and revokes the former Google customer's refresh sessions. The response
is a session for the original phone customer. Completed profiles open Products;
incomplete profiles must finish onboarding.

Blocked or privileged accounts and Google customers with an established profile,
verified phone, password, address, order or payment history cannot be merged
automatically. They retain their separate records and receive a conflict response.
Deleting the canonical customer removes its MongoDB alias records.

The app asks explicitly for the existing account password after the phone conflict.
It keeps the linking password only in temporary memory, clears it on cancellation,
success, logout or expiry, and never places it in route parameters or persistence.
If the app restarts, the customer must enter the password again.

No Firebase phone authentication, Identity Platform upgrade or new paid identity
service is used. WhatsApp template-message charges and existing hosting/database
usage still apply. No automated test sends a real WhatsApp message.

## Staging mobile check

Run `npm start` in `Mahaa` and open the existing compatible development client.
The app `.env` points at `mahaas-staging`. No native dependencies changed, so a
new APK is unnecessary for this test.

1. Create or use a phone customer with a password and completed profile. Note an
   existing order or subscription if available.
2. Sign out and sign in with a Google account that has not completed onboarding.
3. Enter that same phone number on Profile Setup. Choose the account-linking
   option, enter the phone account password and request a WhatsApp OTP.
4. Verify the OTP. The existing profile and history must appear. No new profile
   or password should be requested when that original profile is complete.
5. Sign out, sign in with Google again, and then repeat using phone/password.
   Both must show the same customer and history.
6. Check wrong password/code, resend after cooldown, cancel and restart. None
   should link an account without both proofs.

Automated coverage: backend unit/HTTP tests, real Atlas transaction integration
tests in uniquely named temporary databases, and app flow/startup tests. The real
Google/WhatsApp check above requires the customer's device and receiving number.
