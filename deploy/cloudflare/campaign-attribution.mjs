// M01. Only server-verified account identifiers are used internally. Never
// export rows, tokens, account identifiers, story information or device data.
import { commerceRequest } from "./commerce.mjs";
const DAY=86400000, RETENTION=90*DAY, RETURN_WINDOW=7*DAY, RETURN_GAP=30*60000;
export const PLACEMENTS=Object.freeze({ja01:"ja01",ja01a:"ja01",ja01b:"ja01",sg01:"sg01",ttl01n:"ttl01",ttl01s:"ttl01",au01:"au01",rep01:"rep01",own01:"own01",com01:"com01",fw01:"fw01",kb01:"kb01"});
const HEX=/^[a-f0-9]{64}$/, SUBJECT=/^email-v1:[a-f0-9]{64}$/, BILLING=/^account:v1:[a-f0-9]{64}$/;
const DAY_FORMAT=/^\d{4}-\d{2}-\d{2}$/;
export const campaignEnabled=env=>env.CAMPAIGN_ATTRIBUTION_ENABLED==="true"&&!env.BETA_PREVIEW_PREFIX;
export const privacyOff=request=>request.headers.get("Sec-GPC")==="1"||request.headers.get("DNT")==="1";
export const validPlacement=value=>typeof value==="string"&&Object.hasOwn(PLACEMENTS,value);
export function excludedCampaignAccount(env,subject,email=""){
  return String(env.CAMPAIGN_EXCLUDED_SUBJECTS||"").split(/\s*,\s*/).includes(subject)||
    Boolean(email && [env.FOUNDER_EMAIL,...String(env.BETA_TESTER_EMAILS||"").split(",")].some(v=>typeof v==="string"&&v.trim().toLowerCase()===email.toLowerCase()))||
    /@(?:[a-z0-9-]+\.)*satinlore\.com$/i.test(email)||/@example\.(?:com|net|org)$/i.test(email);
}
export function validClaim(value,now){
  return Boolean(value&&typeof value.reference==="string"&&HEX.test(value.reference)&&validPlacement(value.placement)&&Number.isSafeInteger(value.createdAt)&&
    value.createdAt<=now&&value.createdAt>now-RETURN_WINDOW);
}
export async function claimCampaign(env,request,token){
  if(!campaignEnabled(env)||privacyOff(request)||typeof token!=="string"||!HEX.test(token))return null;
  try{
    const value=await env.AUTH_MAILER?.claimCampaign(token);
    return validClaim(value,Date.now())?value:null;
  }catch{return null;}
}
export function initCampaign(sql){
  sql.exec(`CREATE TABLE IF NOT EXISTS campaign_qa_challenges (
    challenge TEXT PRIMARY KEY REFERENCES password_challenges(id) ON DELETE CASCADE)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS campaign_acquisition (
    subject TEXT PRIMARY KEY, billing_subject TEXT NOT NULL UNIQUE, reference TEXT NOT NULL UNIQUE,
    placement TEXT NOT NULL, touch_at INTEGER NOT NULL, verified_at INTEGER NOT NULL, expires INTEGER NOT NULL,
    excluded INTEGER NOT NULL CHECK(excluded IN(0,1)), first_read_at INTEGER, first_page TEXT, return_at INTEGER)`);
  sql.exec("CREATE INDEX IF NOT EXISTS campaign_acquisition_expiry ON campaign_acquisition(expires)");
  sql.exec("CREATE INDEX IF NOT EXISTS campaign_acquisition_touch ON campaign_acquisition(touch_at)");
  sql.exec(`CREATE TABLE IF NOT EXISTS campaign_costs (
    day TEXT NOT NULL, placement TEXT NOT NULL, usd_cents INTEGER NOT NULL CHECK(usd_cents>=0),
    PRIMARY KEY(day,placement))`);
}
export function recordVerified(sql,{subject,billingSubject,claim,excluded,now}){
  if(!SUBJECT.test(subject)||!BILLING.test(billingSubject)||!validClaim(claim,now))return;
  sql.exec(`INSERT OR IGNORE INTO campaign_acquisition(subject,billing_subject,reference,placement,touch_at,verified_at,expires,excluded)
    VALUES(?,?,?,?,?,?,?,?)`,subject,billingSubject,claim.reference,claim.placement,claim.createdAt,now,claim.createdAt+RETENTION,Number(excluded===true));
}
export function readCampaign(sql,subject,now){
  return sql.exec("SELECT reference FROM campaign_acquisition WHERE subject=? AND expires>?",subject,now).toArray()[0]||null;
}
export function recordIntentionalRead(sql,subject,page,now){
  if(!SUBJECT.test(subject)||typeof page!=="string"||!/^[a-f0-9-]{36}$/.test(page))return;
  sql.exec(`UPDATE campaign_acquisition SET
    return_at=CASE WHEN first_read_at IS NOT NULL AND return_at IS NULL AND first_page<>?
      AND ?-first_read_at>=? AND ?-first_read_at<=? THEN ? ELSE return_at END,
    first_page=COALESCE(first_page,?),first_read_at=COALESCE(first_read_at,?)
    WHERE subject=? AND expires>?`,page,now,RETURN_GAP,now,RETURN_WINDOW,now,page,now,subject,now);
}
export function removeCampaign(sql,subject){
  const row=sql.exec("DELETE FROM campaign_acquisition WHERE subject=? RETURNING reference",subject).toArray()[0];
  return row?.reference||null;
}
export function parseDay(day){
  if(typeof day!=="string"||!DAY_FORMAT.test(day))return null;
  const stamp=Date.parse(day+"T00:00:00Z");
  return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===day?stamp:null;
}
export function validRange(from,until,now){
  return Number.isSafeInteger(from)&&Number.isSafeInteger(until)&&from%DAY===0&&until%DAY===0&&
    from<until&&until-from<=RETENTION&&until<=Math.floor(now/DAY)*DAY+DAY;
}
export function saveCampaignCost(sql,fields,now){
  const {day,placement,usdCents}=fields||{};
  const date=parseDay(day);
  if(date===null||date>now||date<now-RETENTION||!validPlacement(placement)||
    !Number.isSafeInteger(usdCents)||usdCents<0||usdCents>100000000)return false;
  sql.exec(`INSERT INTO campaign_costs(day,placement,usd_cents) VALUES(?,?,?)
    ON CONFLICT(day,placement) DO UPDATE SET usd_cents=excluded.usd_cents`,day,placement,usdCents);
  return true;
}
export function campaignRows(sql,fields,now){
  const {from,until,after=""}=fields||{};
  if(!validRange(from,until,now)||typeof after!=="string"||after!==""&&!SUBJECT.test(after))return null;
  // Paged internal results only, never returned by public or founder HTTP.
  const rows=sql.exec(`SELECT * FROM campaign_acquisition WHERE expires>? AND touch_at>=? AND touch_at<? AND subject>?
    ORDER BY subject LIMIT 81`,now,from,until,after).toArray();
  const page=rows.slice(0,80);
  const costs=after?[]:sql.exec(`SELECT placement,SUM(usd_cents) usdCents FROM campaign_costs WHERE day>=? AND day<? GROUP BY placement`,
    new Date(from).toISOString().slice(0,10),new Date(until).toISOString().slice(0,10)).toArray();
  return {rows:page,next:rows.length>80?page.at(-1).subject:null,costs};
}
export function aggregateCampaign(rows,costs,conversions){
  const totals=new Map(), rollups=new Map();
  const blank=()=>({verified:0,firstReads:0,returns7d:0,grossPaid:0,netPaid:0,reversed:0,cancelled:0,qaVerified:0,qaFirstReads:0,usdCents:0,costRecorded:false});
  const get=(map,key)=>{if(!map.has(key))map.set(key,blank());return map.get(key);};
  for(const row of rows){
    if(!validPlacement(row.placement))continue;
    for(const m of [get(totals,row.placement),get(rollups,PLACEMENTS[row.placement])]){
      if(row.excluded){m.qaVerified++;m.qaFirstReads+=Number(row.first_read_at!==null);continue;}
      m.verified++;m.firstReads+=Number(row.first_read_at!==null);m.returns7d+=Number(row.return_at!==null);
      const p=conversions.get(row.billing_subject);
      if(p){m.grossPaid++;m.netPaid+=Number(p.netPaid===true);m.reversed+=Number(p.reversed===true);m.cancelled+=Number(p.cancelled===true);}
    }
  }
  for(const c of costs){
    if(!validPlacement(c.placement))continue;
    for(const m of [get(totals,c.placement),get(rollups,PLACEMENTS[c.placement])]){m.usdCents+=Number(c.usdCents);m.costRecorded=true;}
  }
  const format=map=>Array.from(map,([placement,m])=>({placement,...m,
    costPerVerifiedUsd:m.costRecorded&&m.verified?m.usdCents/100/m.verified:null,
    costPerFirstReadUsd:m.costRecorded&&m.firstReads?m.usdCents/100/m.firstReads:null,
    costPerNetPaidUsd:m.costRecorded&&m.netPaid?m.usdCents/100/m.netPaid:null})).sort((a,b)=>a.placement.localeCompare(b.placement));
  return {placements:format(totals),channels:format(rollups)};
}
export async function campaignReport(env,readPage,from,until){
  const rows=[],costs=[],payments=new Map();
  let after="";
  do{
    const data=await readPage({from,until,after});
    if(!data||!Array.isArray(data.rows)||!Array.isArray(data.costs))throw Error("Campaign report unavailable");
    costs.push(...data.costs);
    const refs=data.rows.map(r=>r.reference);
    const active=await env.AUTH_MAILER.activeCampaigns(refs);
    if(!Array.isArray(active))throw Error("Campaign report unavailable");
    const allowed=new Map(active.map(v=>[v.reference,v]));
    for(const row of data.rows){
      const touch=allowed.get(row.reference);
      if(touch?.placement===row.placement&&touch.createdAt===row.touch_at){
        // A founder can add exclusions after registration without exporting IDs.
        rows.push({...row,excluded:row.excluded||excludedCampaignAccount(env,row.subject)});
      }
    }
    after=data.next;
  }while(after);
  const eligible=rows.filter(row=>!row.excluded);
  // Read the main ledger, never the isolated Stripe test realm. Failed reads
  // fail the report rather than silently reporting zero conversions.
  for(let i=0;i<eligible.length;i+=24){
    const accounts=eligible.slice(i,i+24).map(r=>({subject:r.billing_subject,verifiedAt:r.verified_at}));
    const response=await commerceRequest(env.COMMERCE,{action:"campaignConversions",fields:{accounts}});
    if(!response.ok)throw Error("Commerce reconciliation unavailable");
    const {conversions}=await response.json();
    if(!Array.isArray(conversions))throw Error("Commerce reconciliation unavailable");
    for(const p of conversions)payments.set(p.subject,p);
  }
  return {from:new Date(from).toISOString().slice(0,10),untilExclusive:new Date(until).toISOString().slice(0,10),
    asOf:new Date().toISOString(),...aggregateCampaign(rows,costs,payments)};
}
