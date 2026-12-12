import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {initCampaign,recordVerified,recordIntentionalRead,removeCampaign,readCampaign,aggregateCampaign,validClaim,saveCampaignCost,campaignRows,excludedCampaignAccount} from "../deploy/cloudflare/campaign-attribution.mjs";
const now=Date.UTC(2026,11,12,12), day=86400000;
const subject="email-v1:"+"a".repeat(64), billingSubject="account:v1:"+"b".repeat(64), reference="c".repeat(64);
const page="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", other="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const claim={reference,placement:"ttl01n",createdAt:now-1000};
function db(){
  const db=new DatabaseSync(":memory:");db.exec("PRAGMA foreign_keys=ON;CREATE TABLE password_challenges(id TEXT PRIMARY KEY)");
  const sql={exec(statement,...args){const p=db.prepare(statement);return {toArray:()=>p.all(...args),one:()=>p.get(...args),...(!p.columns().length?(p.run(...args),{}):{})};}};
  initCampaign(sql);return {db,sql};
}
test("verified first-touch once, first intentional read once, separate seven-day return, withdrawal",()=>{
  const {db:database,sql}=db();
  recordVerified(sql,{subject,billingSubject,claim,excluded:false,now});
  recordVerified(sql,{subject,billingSubject,claim:{...claim,placement:"ja01"},excluded:false,now:now+10});
  assert.equal(readCampaign(sql,subject,now).reference,reference);
  recordIntentionalRead(sql,subject,page,now+1000);
  recordIntentionalRead(sql,subject,page,now+2*3600000);
  recordIntentionalRead(sql,subject,other,now+2000);
  let row=database.prepare("SELECT * FROM campaign_acquisition").get();
  assert.equal(row.placement,"ttl01n");assert.equal(row.first_read_at,now+1000);assert.equal(row.return_at,null);
  recordIntentionalRead(sql,subject,other,now+3600000);
  row=database.prepare("SELECT * FROM campaign_acquisition").get();assert.equal(row.return_at,now+3600000);
  assert.equal(removeCampaign(sql,subject),reference);assert.equal(readCampaign(sql,subject,now),null);
  database.close();
});
test("invalid/expired references, QA and zero denominators are excluded",()=>{
  assert.equal(validClaim({...claim,placement:"evil"},now),false);
  assert.equal(validClaim({...claim,createdAt:now-7*day},now),false);
  assert.equal(excludedCampaignAccount({},subject,"team+qa@satinlore.com"),true);
  const row={placement:"ttl01n",billing_subject:billingSubject,excluded:0,first_read_at:now,return_at:null};
  const result=aggregateCampaign([row,{...row,placement:"ttl01s",excluded:1}],[
    {placement:"ttl01n",usdCents:3000},{placement:"sg01",usdCents:8000}
  ],new Map([[billingSubject,{netPaid:false,reversed:true,cancelled:true}]]));
  const channel=result.channels.find(x=>x.placement==="ttl01");
  assert.equal(channel.verified,1);assert.equal(channel.qaVerified,1);assert.equal(channel.grossPaid,1);assert.equal(channel.netPaid,0);
  assert.equal(channel.costPerFirstReadUsd,30);assert.equal(channel.costPerNetPaidUsd,null);
  assert.equal(result.placements.find(x=>x.placement==="sg01").costPerFirstReadUsd,null);
});

test("cohort dates, actual costs, no zero-denominator fiction and cross-placement dedupe",()=>{
  const {db:database,sql}=db();
  recordVerified(sql,{subject,billingSubject,claim,excluded:false,now});
  recordVerified(sql,{subject:"email-v1:"+"d".repeat(64),billingSubject:"account:v1:"+"e".repeat(64),claim,excluded:false,now});
  assert.equal(database.prepare("SELECT count(*) AS n FROM campaign_acquisition").get().n,1);
  assert.equal(saveCampaignCost(sql,{day:"2026-12-12",placement:"ttl01n",usdCents:3000},now),true);
  assert.equal(saveCampaignCost(sql,{day:"2026-12-12",placement:"ttl01n",usdCents:3200},now),true);
  assert.equal(saveCampaignCost(sql,{day:"2026-12-12",placement:"unknown",usdCents:10},now),false);
  const report=campaignRows(sql,{from:Date.UTC(2026,11,12),until:Date.UTC(2026,11,13)},now);
  assert.equal(report.rows.length,1);
  const data=aggregateCampaign(report.rows,report.costs,new Map());
  assert.equal(data.channels[0].usdCents,3200);
  assert.equal(data.channels[0].costPerVerifiedUsd,32);
  assert.equal(data.channels[0].costPerFirstReadUsd,null);
  assert.doesNotMatch(JSON.stringify(data),/email-v1:|account:v1:|reference|first_page/);
  assert.equal(campaignRows(sql,{from:Date.UTC(2026,11,12),until:Date.UTC(2026,11,12)},now),null);
  database.close();
});
