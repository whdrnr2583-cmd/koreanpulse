import { it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { MemoryD1 } from './memory-d1';
import { handlePolarEvent, type PolarEnv } from '../src/polar';
import { deliverPendingPolarEmails } from '../src/polar-billing';
import { validateAndCharge } from '../src/license';

function fresh() {
  const db=new MemoryD1();
  for(const name of ['0001_licenses.sql','0002_pricing_v2.sql','0003_waitlist.sql','0004_billing_lifecycle.sql'])
    db.db.exec(readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8'));
  return db;
}
function env(db:MemoryD1):PolarEnv { return {DB:db as any,POLAR_WEBHOOK_SECRET:'synthetic',POLAR_PRODUCT_SOLO:'solo',POLAR_PRODUCT_ANALYST:'analyst',POLAR_PRODUCT_DESK:'desk'}; }
function event(type='subscription.active', overrides:Record<string,unknown>={}, ms=Date.now()-10000) {
  return {type,timestamp:new Date(ms).toISOString(),data:{id:'test-sub',status:'active',modified_at:new Date(ms).toISOString(),
    customer:{email:'review@example.invalid'},product_id:'solo',current_period_start:new Date(Date.now()-3600000).toISOString(),
    current_period_end:new Date(Date.now()+86400000).toISOString(),...overrides}};
}
function lic(db:MemoryD1) { return db.db.prepare('SELECT * FROM licenses').get() as any; }
function insert(db:MemoryD1,start:string,calls=2000,lifetime=0) {
  db.db.prepare(`INSERT INTO licenses(key,plan,customer_email,active,period_calls,period_started_at,is_lifetime,metadata)
    VALUES('kp_synthetic','solo','review@example.invalid',1,?,?,?,'{}')`).run(calls,start,lifetime);
}

it('incomplete state followed by the first paid grant queues exactly one license email, including concurrent delivery',async()=>{
  const db=fresh(),e=env(db),ms=Date.now()-10000;
  try {
    await handlePolarEvent(e,event('subscription.created',{status:'incomplete'},ms),'created');
    expect(lic(db)).toBeUndefined();
    const paid=event('subscription.active',{},ms+1000);
    await Promise.all([handlePolarEvent(e,paid,'paid'),handlePolarEvent(e,paid,'paid-2')]);
    await handlePolarEvent(e,paid,'paid');
    expect(lic(db).active).toBe(1);
    expect((db.db.prepare('SELECT COUNT(*) n FROM license_email_outbox').get() as any).n).toBe(1);
  }finally{db.db.close();}
});

it('a legacy grant is not remailed on an event or quota initialization',async()=>{
  const db=fresh(),e=env(db);
  try {
    insert(db,new Date().toISOString(),123);
    await handlePolarEvent(e,event(),'active');
    expect((db.db.prepare('SELECT COUNT(*) n FROM license_email_outbox').get() as any).n).toBe(0);
    expect(lic(db).period_calls).toBe(123);
    expect((await validateAndCharge(e.DB,'kp_synthetic')).period_calls).toBe(124);
  }finally{db.db.close();}
});

it('ending an older lower plan cannot downgrade a live higher plan; revoking the higher one falls back',async()=>{
  const db=fresh(),e=env(db),ms=Date.now()-10000;
  try {
    await handlePolarEvent(e,event('subscription.active',{id:'old'},ms),'old');
    await handlePolarEvent(e,event('subscription.active',{id:'new',product_id:'analyst'},ms+1000),'new');
    const key=lic(db).key;
    await handlePolarEvent(e,event('subscription.canceled',{id:'old',cancel_at_period_end:true},ms+2000),'old-cancel');
    expect(lic(db).plan).toBe('analyst');
    expect(JSON.parse(lic(db).metadata).polar_subscription_id).toBe('new');
    await handlePolarEvent(e,event('subscription.revoked',{id:'new'},ms+3000),'new-revoke');
    expect((await validateAndCharge(e.DB,key)).plan).toBe('solo');
    expect(lic(db).active).toBe(1);
  }finally{db.db.close();}
});

it('natural higher-plan expiry recomputes the effective tier at charging time',async()=>{
  const db=fresh(),e=env(db),ms=Date.now()-10000;
  try {
    await handlePolarEvent(e,event('subscription.active',{id:'low'},ms),'low');
    await handlePolarEvent(e,event('subscription.active',{id:'high',product_id:'analyst',cancel_at_period_end:true},ms+1000),'high');
    db.db.prepare("UPDATE polar_subscription_state SET access_end=? WHERE subscription_id='high'").run(Date.now()-1);
    expect((await validateAndCharge(e.DB,lic(db).key)).plan).toBe('solo');
    expect(lic(db).plan).toBe('solo');
  }finally{db.db.close();}
});

it('only one concurrent request can consume the last monthly unit',async()=>{
  const db=fresh();
  try {
    insert(db,new Date().toISOString(),1999);
    const answers=await Promise.all(Array.from({length:8},()=>validateAndCharge(db as any,'kp_synthetic')));
    expect(answers.filter(r=>r.ok)).toHaveLength(1);
    expect(answers.filter(r=>r.code==='quota_exceeded')).toHaveLength(7);
    expect(lic(db).period_calls).toBe(2000);
  }finally{db.db.close();}
});

it('revocation between the initial read and atomic charge rejects without consuming a unit',async()=>{
  const db=fresh();
  try {
    insert(db,new Date().toISOString(),10);
    const prepare=db.prepare.bind(db);let changed=false;
    db.prepare=(sql:string)=>{
      if(sql.startsWith('UPDATE licenses SET')&&!changed){changed=true;db.db.exec('UPDATE licenses SET active=0');}
      return prepare(sql);
    };
    expect((await validateAndCharge(db as any,'kp_synthetic')).code).toBe('inactive');
    expect(lic(db).period_calls).toBe(10);
  }finally{db.db.close();}
});

it('plan changes, duplicate webhooks and renewal notifications cannot refill within a quota month',async()=>{
  const db=fresh(),e=env(db),ms=Date.now()-10000;
  try {
    await handlePolarEvent(e,event('subscription.active',{},ms),'paid');
    db.db.exec('UPDATE licenses SET period_calls=100');
    await validateAndCharge(e.DB,lic(db).key);
    const anchor=JSON.parse(lic(db).metadata).quota_anchor_ms;
    await handlePolarEvent(e,event('subscription.updated',{product_id:'analyst'},ms+1000),'upgrade');
    await handlePolarEvent(e,event('subscription.cycled',{},ms+2000),'cycled');
    await handlePolarEvent(e,event('subscription.cycled',{},ms+2000),'cycled');
    await handlePolarEvent(e,{type:'order.paid',data:{id:'paid-order',subscription_id:'test-sub'}},'paid-order');
    expect((await validateAndCharge(e.DB,lic(db).key)).period_calls).toBe(102);
    expect(JSON.parse(lic(db).metadata).quota_anchor_ms).toBe(anchor);
  }finally{db.db.close();}
});

it.each([0,1])('monthly anniversary retains Jan31 through leap February, for lifetime=%s',async(lifetime)=>{
  const db=fresh(); const clock=vi.spyOn(Date,'now');
  try {
    insert(db,'2028-01-31T04:05:06.000Z',2000,lifetime);
    clock.mockReturnValue(Date.parse('2028-02-29T04:05:05Z'));
    expect((await validateAndCharge(db as any,'kp_synthetic')).code).toBe('quota_exceeded');
    clock.mockReturnValue(Date.parse('2028-02-29T04:05:06Z'));
    expect((await validateAndCharge(db as any,'kp_synthetic')).period_calls).toBe(1);
    db.db.exec('UPDATE licenses SET period_calls=2000');
    clock.mockReturnValue(Date.parse('2028-03-30T04:05:06Z'));
    expect((await validateAndCharge(db as any,'kp_synthetic')).code).toBe('quota_exceeded');
    clock.mockReturnValue(Date.parse('2028-03-31T04:05:06Z'));
    const answers=await Promise.all(Array.from({length:4},()=>validateAndCharge(db as any,'kp_synthetic')));
    expect(answers.every(r=>r.ok)).toBe(true);expect(lic(db).period_calls).toBe(4);
    expect(lic(db).period_started_at).toBe('2028-03-31T04:05:06.000Z');
  }finally{clock.mockRestore();db.db.close();}
});

it('an expired grant cannot be revived or refilled by a new monthly quota window',async()=>{
  const db=fresh(),e=env(db);
  try {
    await handlePolarEvent(e,event(),'paid');
    db.db.exec("UPDATE licenses SET period_calls=2000,period_started_at='2020-01-31T00:00:00Z'");
    db.db.prepare('UPDATE polar_subscription_state SET access_end=?').run(Date.now()-1);
    expect((await validateAndCharge(e.DB,lic(db).key)).code).toBe('inactive');
    expect(lic(db).period_calls).toBe(2000);
  }finally{db.db.close();}
});

it('invalid cost units cannot reduce usage or bypass limits',async()=>{
  const db=fresh();
  try {
    insert(db,new Date().toISOString(),100);
    for(const cost of [0,-1,0.5,NaN,Infinity]) expect((await validateAndCharge(db as any,'kp_synthetic',cost)).code).toBe('invalid');
    expect(lic(db).period_calls).toBe(100);
  }finally{db.db.close();}
});

it('persistent failures do not starve a healthy later email, and retries keep stable idempotency',async()=>{
  const db=fresh(),e={...env(db),RESEND_API_KEY:'synthetic',RESEND_FROM:'review@example.invalid'};
  let now=Date.now();const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  const send=vi.fn(async(_url:unknown,init:any)=>new Response('{}',{status:JSON.stringify(JSON.parse(init.body).to).includes('healthy@')?200:503}));
  vi.stubGlobal('fetch',send);
  try {
    for(let index=0;index<11;index++) await handlePolarEvent(e,event('subscription.active',{
      id:`sub-${index}`,customer:{email:index===10?'healthy@example.invalid':`failed-${index}@example.invalid`}}),`evt-${index}`);
    db.db.exec("UPDATE license_email_outbox SET delivery_id=CASE WHEN email LIKE 'healthy@%' THEN 'zz-last' ELSE 'aa-'||email END");
    for(let sweep=0;sweep<3;sweep++){now+=900000;await deliverPendingPolarEmails(e);}
    const healthy=db.db.prepare("SELECT attempts,sent_at FROM license_email_outbox WHERE delivery_id='zz-last'").get() as any;
    expect(healthy.attempts).toBe(1);expect(healthy.sent_at).not.toBeNull();
    const retryKeys=send.mock.calls.map(call=>(call[1] as any).headers['Idempotency-Key']);
    expect(retryKeys.filter(key=>key==='zz-last')).toHaveLength(1);
    expect(new Set(retryKeys).size).toBe(11);
  }finally{vi.unstubAllGlobals();clock.mockRestore();db.db.close();}
});

it.each([false,true])('a changed subscription recipient is withheld, including during claim=%s',async(changedDuringClaim)=>{
  const db=fresh(),e={...env(db),RESEND_API_KEY:'synthetic',RESEND_FROM:'review@example.invalid'},ms=Date.now()-10000;
  const send=vi.fn(async()=>new Response('{}',{status:200}));vi.stubGlobal('fetch',send);
  const change=()=>handlePolarEvent(e,event('subscription.updated',{customer:{email:'new@example.invalid'}},ms+1000),'email-changed');
  try {
    await handlePolarEvent(e,event('subscription.active',{},ms),'active');
    if(changedDuringClaim) {
      const prepare=db.prepare.bind(db);
      db.prepare=(sql:string)=>{
        const statement=prepare(sql);
        if(sql.startsWith('SELECT delivery_id FROM license_email_outbox')) {
          const all=statement.all.bind(statement);
          statement.all=async()=>{const result=await all();await change();return result;};
        }
        return statement;
      };
    } else await change();
    await deliverPendingPolarEmails(e);
    expect(send).not.toHaveBeenCalled();
    const pending=db.db.prepare('SELECT attempts,sent_at FROM license_email_outbox').get() as any;
    expect(pending.attempts).toBe(0);expect(pending.sent_at).toBeNull();
  }finally{vi.unstubAllGlobals();db.db.close();}
});

it('recipient case normalization retains the original delivery identity',async()=>{
  const db=fresh(),e={...env(db),RESEND_API_KEY:'synthetic',RESEND_FROM:'review@example.invalid'};
  const send=vi.fn(async()=>new Response('{}',{status:200}));vi.stubGlobal('fetch',send);
  try {
    await handlePolarEvent(e,event(),'active');
    db.db.exec("UPDATE polar_subscription_state SET email=' REVIEW@EXAMPLE.INVALID '");
    await deliverPendingPolarEmails(e);
    expect(send).toHaveBeenCalledTimes(1);
    const init=send.mock.calls[0] as unknown as [string,RequestInit];
    expect((init[1].headers as Record<string,string>)['Idempotency-Key']).toBe(`license-issued/${lic(db).key}`);
  }finally{vi.unstubAllGlobals();db.db.close();}
});

it('license onboarding describes paused hosted access and supports local installation',async()=>{
  const db=fresh(),e={...env(db),RESEND_API_KEY:'synthetic',RESEND_FROM:'review@example.invalid'};
  const send=vi.fn(async(_url:unknown,_init:any)=>new Response('{}',{status:200}));vi.stubGlobal('fetch',send);
  try{
    await handlePolarEvent(e,event(),'active');await deliverPendingPolarEmails(e);expect(send).toHaveBeenCalledTimes(1);
    const body=JSON.parse(send.mock.calls[0][1].body).text;
    expect(body).toContain('Hosted access is currently paused');
    expect(body).toContain('The default local installation does not activate these paid tools');
    expect(body).toContain('pip install koreanpulse');
    expect(body).not.toContain('server_url');
    expect(body).not.toContain('Q3 2026 ship targets');
  }
  finally{vi.unstubAllGlobals();db.db.close();}
});
