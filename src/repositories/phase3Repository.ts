import { collection } from "../config/mongodb";
import { ProcurementOrder, RouteExpense, Supplier, Vehicle } from "../models/domain";

const stripId = <T extends Record<string, any>>(doc: T | null): T | null => {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return rest as T;
};

const stripIds = <T extends Record<string, any>>(docs: T[]): T[] =>
  docs.map((d) => {
    const { _id, ...rest } = d;
    return rest as T;
  });

export const phase3Repository = {
  /* ---------- Vehicles ---------- */
  async listVehicles(): Promise<Vehicle[]> {
    const col = await collection<Vehicle>("vehicles");
    return stripIds(await col.find({}).sort({ isActive: -1, label: 1 }).toArray());
  },

  async getVehicleById(id: string): Promise<Vehicle | null> {
    const col = await collection<Vehicle>("vehicles");
    return stripId(await col.findOne({ id }));
  },

  async getVehicleByLabel(label: string): Promise<Vehicle | null> {
    const col = await collection<Vehicle>("vehicles");
    return stripId(await col.findOne({ label }));
  },

  async saveVehicle(vehicle: Vehicle): Promise<Vehicle> {
    const col = await collection<Vehicle>("vehicles");
    await col.replaceOne({ id: vehicle.id }, vehicle, { upsert: true });
    return vehicle;
  },

  async deleteVehicle(id: string): Promise<boolean> {
    const col = await collection<Vehicle>("vehicles");
    const res = await col.deleteOne({ id });
    return res.deletedCount > 0;
  },

  /* ---------- Suppliers ---------- */
  async listSuppliers(): Promise<Supplier[]> {
    const col = await collection<Supplier>("suppliers");
    return stripIds(await col.find({}).sort({ isActive: -1, name: 1 }).toArray());
  },

  async getSupplierById(id: string): Promise<Supplier | null> {
    const col = await collection<Supplier>("suppliers");
    return stripId(await col.findOne({ id }));
  },

  async saveSupplier(supplier: Supplier): Promise<Supplier> {
    const col = await collection<Supplier>("suppliers");
    await col.replaceOne({ id: supplier.id }, supplier, { upsert: true });
    return supplier;
  },

  /* ---------- Procurement Orders ---------- */
  async listProcurementOrders(params: { from?: string; to?: string; supplierId?: string }): Promise<ProcurementOrder[]> {
    const col = await collection<ProcurementOrder>("procurementOrders");
    const filter: Record<string, any> = {};
    if (params.from || params.to) {
      filter.date = {};
      if (params.from) filter.date.$gte = params.from;
      if (params.to) filter.date.$lte = params.to;
    }
    if (params.supplierId) filter.supplierId = params.supplierId;
    return stripIds(await col.find(filter).sort({ date: -1, createdAt: -1 }).limit(300).toArray());
  },

  async getProcurementOrderById(id: string): Promise<ProcurementOrder | null> {
    const col = await collection<ProcurementOrder>("procurementOrders");
    return stripId(await col.findOne({ id }));
  },

  async saveProcurementOrder(order: ProcurementOrder): Promise<ProcurementOrder> {
    const col = await collection<ProcurementOrder>("procurementOrders");
    await col.replaceOne({ id: order.id }, order, { upsert: true });
    return order;
  },

  /* ---------- Route Expenses ---------- */
  async listExpenses(params: { from?: string; to?: string; routeId?: string }): Promise<RouteExpense[]> {
    const col = await collection<RouteExpense>("routeExpenses");
    const filter: Record<string, any> = {};
    if (params.from || params.to) {
      filter.date = {};
      if (params.from) filter.date.$gte = params.from;
      if (params.to) filter.date.$lte = params.to;
    }
    if (params.routeId) filter.routeId = params.routeId;
    return stripIds(await col.find(filter).sort({ date: -1, createdAt: -1 }).limit(500).toArray());
  },

  async getExpenseById(id: string): Promise<RouteExpense | null> {
    const col = await collection<RouteExpense>("routeExpenses");
    return stripId(await col.findOne({ id }));
  },

  async insertExpense(expense: RouteExpense): Promise<RouteExpense> {
    const col = await collection<RouteExpense>("routeExpenses");
    await col.insertOne(expense);
    return expense;
  },

  async deleteExpense(id: string): Promise<boolean> {
    const col = await collection<RouteExpense>("routeExpenses");
    const res = await col.deleteOne({ id });
    return res.deletedCount > 0;
  },
};
