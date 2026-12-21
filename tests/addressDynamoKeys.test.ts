import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address } from "../src/models/domain";
import { userRepository } from "../src/repositories/userRepository";
import { addressService } from "../src/services/addressService";
import { mockMongoFromLegacyFixtures } from "./helpers/mongoStore";
const UID="user-1";
function address(id:string,extra:Partial<Address>={}):Address {
 return {id,customName:"Home",contactName:"Test",phoneNumber:"9000000000",houseNumber:"1",locality:"Street",city:"City",country:"India",state:"TN",postalCode:"600001",addressType:"Home",isDefault:false,isApproved:"pending",...extra};
}
beforeEach(()=>{
 const table=new Map<string,any>();
 table.set("USER#"+UID+"|PROFILE",{PK:"USER#"+UID,SK:"PROFILE",uid:UID,id:UID,name:"Test",role:"user",phoneNumber:"",phoneVerified:false});
 for(const item of [address("a1",{isDefault:true}),address("a2")])table.set("USER#"+UID+"|ADDRESS#"+item.id,{...item,PK:"USER#"+UID,SK:"ADDRESS#"+item.id});
 table.set("USER#other|ADDRESS#a1",{...address("a1"),PK:"USER#other",SK:"ADDRESS#a1"});
 mockMongoFromLegacyFixtures(table);
 vi.stubGlobal("fetch",vi.fn(async()=>({ok:true,json:async()=>({})})));
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
describe("MongoDB address ownership and atomic mutations",()=>{
 it("getAddressById scopes the query to its owner",async()=>{
  expect((await userRepository.getAddressById(UID,"a1"))?.id).toBe("a1");
  expect(await userRepository.getAddressById("missing","a1")).toBeNull();
 });
 it("saving a default address clears only the owner's previous default",async()=>{
  await userRepository.saveAddress(UID,address("a3",{isDefault:true}),[address("a1",{isDefault:true})]);
  expect((await userRepository.getAddresses(UID)).filter(a=>a.isDefault).map(a=>a.id)).toEqual(["a3"]);
  expect(await userRepository.getAddressById("other","a1")).not.toBeNull();
 });
 it("deleting the default promotes the requested remaining address",async()=>{
  await userRepository.deleteAddress(UID,"a1","a2",[address("a2")]);
  expect(await userRepository.getAddressById(UID,"a1")).toBeNull();
  expect((await userRepository.getAddressById(UID,"a2"))?.isDefault).toBe(true);
 });
 it("setDefaultAddress leaves exactly one default",async()=>{
  await userRepository.setDefaultAddress(UID,"a2",[]);
  expect((await userRepository.getAddresses(UID)).filter(a=>a.isDefault).map(a=>a.id)).toEqual(["a2"]);
 });
 it("addressService.addAddress preserves approval rules",async()=>{
  const {id,isApproved,createdAt,updatedAt,...input}=address("new");
  const profile=await addressService.addAddress(UID,input,true);
  expect(profile?.addresses?.filter(a=>a.isDefault)).toHaveLength(1);
  expect(profile?.addresses?.every(a=>a.isApproved==="pending")).toBe(true);
 });
 it("editing an address requires review and preserves the ID",async()=>{
  await addressService.editAddress(UID,"a1",{customName:"New"},true);
  expect(await userRepository.getAddressById(UID,"a1")).toMatchObject({id:"a1",customName:"New",isApproved:"pending"});
 });
 it("reviewAddressApproval succeeds once and rejects repeated review",async()=>{
  await addressService.reviewAddressApproval({userId:UID,addressId:"a2",isApproved:"approved",orderIds:[]});
  await expect(addressService.reviewAddressApproval({userId:UID,addressId:"a2",isApproved:"declined",orderIds:[]})).rejects.toMatchObject({code:"ALREADY_REVIEWED"});
 });
 it("a missing target default cannot clear the existing default",async()=>{
  await expect(userRepository.setDefaultAddress(UID,"missing",[])).rejects.toBeTruthy();
  expect((await userRepository.getAddressById(UID,"a1"))?.isDefault).toBe(true);
 });
});
