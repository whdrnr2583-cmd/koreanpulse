import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { MemoryD1 } from './memory-d1';
import { handlePolarEvent, type PolarEnv } from '../src/polar';
import { deliverPendingPolarEmails } from '../src/polar-billing';
import { validateAndCharge } from '../src/license';
import worker from '../src/index';

function fresh() {
  const db=new MemoryD1();
  for(const name of ['0001_licenses.sql','0002_pricing_v2.sql','0003_waitlist.sql','0004_billing_lifecycle.sql'])
    db.db.exec(readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8'));
  return db;
}
function env(db:MemoryD1):PolarEnv { return { DB:db as any, POLAR_WEBHOOK_SECRET:'polar_whs_test_only',POLAR_PRODUCT_SOLO:'product-solo',POLAR_PRODUCT_ANALYST:'product-analyst' }; }
function event(type='subscription.active',overrides:Record<string,unknown>={},ms=Date.now()-10000) {
  return { type,timestamp:new Date(ms).toISOString(),data:{id:'sub-test',status:'active',modified_at:new Date(ms).toISOString(),
    customer:{email:'test@example.invalid'},product_id:'product-solo',current_period_end:new Date(Date.now()+86400000).toISOString(),...overrides} };
}
function row(db:MemoryD1) {return db.db.prepare('SELECT * FROM licenses').get() as any;}

describe('Polar subscription lifecycle and recovery',()=>{
  it('retired Lemon Squeezy endpoint cannot issue licenses even if old secrets remain',async()=>{
    const db=fresh();
    try {
      const response=await worker.fetch(new Request('https://example.invalid/webhook/lemonsqueezy',{method:'POST',body:'{}'}),
        {...env(db),LEMONSQUEEZY_WEBHOOK_SECRET:'old-secret-present'} as any);
      expect(response.status).toBe(410);
      expect(row(db)).toBeUndefined();
    }finally{db.db.close();}
  });
  it('incomplete cannot grant, cancel reservation preserves, revoke wins over late active and expiry is enforced',async()=>{
    const db=fresh(),bindings=env(db),ms=Date.now()-10000;
    try {
      await handlePolarEvent(bindings,event('subscription.created',{status:'incomplete'},ms),'created');expect(row(db)).toBeUndefined();
      await handlePolarEvent(bindings,event('subscription.active',{},ms+1000),'active');const key=row(db).key;
      await handlePolarEvent(bindings,event('subscription.canceled',{cancel_at_period_end:true},ms+2000),'cancel');expect(row(db).active).toBe(1);
      expect((await validateAndCharge(bindings.DB,key)).ok).toBe(true);
      db.db.prepare('UPDATE polar_subscription_state SET access_end=?').run(Date.now()-1);
      expect((await validateAndCharge(bindings.DB,key)).code).toBe('inactive');
      await handlePolarEvent(bindings,event('subscription.revoked',{status:'unpaid',customer:{}},ms+3000),'revoke');
      await handlePolarEvent(bindings,event('subscription.active',{},ms+2500),'late');expect(row(db).active).toBe(0);
      await handlePolarEvent(bindings,event('subscription.active',{},ms+3000),'same-time');expect(row(db).active).toBe(0);
    }finally{db.db.close();}
  });
  it('old subscription ending cannot revoke a newer subscription on the same license',async()=>{
    const db=fresh(),bindings=env(db),ms=Date.now()-10000;
    try {
      await handlePolarEvent(bindings,event('subscription.active',{id:'old'},ms),'old');const key=row(db).key;
      await handlePolarEvent(bindings,event('subscription.active',{id:'new',product_id:'product-analyst'},ms+1000),'new');
      await handlePolarEvent(bindings,event('subscription.revoked',{id:'old'},ms+2000),'old-end');
      expect(row(db).key).toBe(key);expect(row(db).active).toBe(1);expect(row(db).plan).toBe('analyst');
      expect(JSON.parse(row(db).metadata).polar_subscription_id).toBe('new');
      await handlePolarEvent(bindings,event('subscription.revoked',{id:'new'},ms+3000),'new-end');expect(row(db).active).toBe(0);
    }finally{db.db.close();}
  });
  it('batch failure rolls back state, license and dedup and can be retried',async()=>{
    const db=fresh(),bindings=env(db);
    try {
      db.failLicenseWriteOnce=true;const e=event();
      await expect(handlePolarEvent(bindings,e,'retry')).rejects.toThrow();
      expect(row(db)).toBeUndefined();expect((db.db.prepare('SELECT COUNT(*) n FROM webhook_events').get() as any).n).toBe(0);
      await handlePolarEvent(bindings,e,'retry');expect(row(db).active).toBe(1);
      expect((await handlePolarEvent(bindings,e,'retry')).action).toBe('duplicate_ignored');
    }finally{db.db.close();}
  });
  it('concurrent deliveries use one canonical key and outbox entry',async()=>{
    const db=fresh(),bindings=env(db);
    try {
      const e=event();await Promise.all([handlePolarEvent(bindings,e,'one'),handlePolarEvent(bindings,e,'one'),handlePolarEvent(bindings,e,'two')]);
      expect((db.db.prepare('SELECT COUNT(*) n FROM licenses').get() as any).n).toBe(1);
      expect((db.db.prepare('SELECT COUNT(*) n FROM license_email_outbox').get() as any).n).toBe(1);
    }finally{db.db.close();}
  });
  it('past-due never extends the previously paid period or grants an unpaid new subscription',async()=>{
    const db=fresh(),bindings=env(db),ms=Date.now()-10000;
    try {
      await handlePolarEvent(bindings,event('subscription.active',{},ms),'paid');
      const end=(db.db.prepare('SELECT period_end FROM polar_subscription_state').get() as any).period_end;
      await handlePolarEvent(bindings,event('subscription.past_due',{status:'past_due',current_period_end:new Date(end+86400000).toISOString()},ms+1000),'past-due');
      expect(row(db).active).toBe(1);expect((db.db.prepare('SELECT period_end FROM polar_subscription_state').get() as any).period_end).toBe(end);
      await handlePolarEvent(bindings,event('subscription.created',{id:'unpaid-new',status:'past_due',customer:{email:'unpaid@example.invalid'}},ms+2000),'unpaid');
      expect((db.db.prepare("SELECT COUNT(*) n FROM licenses WHERE customer_email='unpaid@example.invalid'").get() as any).n).toBe(0);
    }finally{db.db.close();}
  });
  it('keeps existing lifetime rights and quota counters',async()=>{
    const db=fresh(),bindings=env(db);
    try {
      db.db.prepare(`INSERT INTO licenses(key,plan,customer_email,active,period_calls,is_lifetime,metadata) VALUES('kp_lifetime','analyst','test@example.invalid',1,123,1,'{}')`).run();
      await handlePolarEvent(bindings,event(),'active');await handlePolarEvent(bindings,event('subscription.revoked',{},Date.now()-1000),'end');
      expect(row(db).active).toBe(1);expect(row(db).plan).toBe('analyst');expect(row(db).period_calls).toBe(123);
    }finally{db.db.close();}
  });
  it('legacy latest subscription is not revoked by an unrelated old event',async()=>{
    const db=fresh(),bindings=env(db);
    try {
      db.db.prepare(`INSERT INTO licenses(key,plan,customer_email,active,metadata) VALUES('kp_legacy','solo','test@example.invalid',1,?)`)
        .run(JSON.stringify({provider:'polar',polar_subscription_id:'legacy-new'}));
      db.db.exec(readFileSync(new URL('../migrations/0004_billing_lifecycle.sql',import.meta.url),'utf8'));
      await handlePolarEvent(bindings,event('subscription.revoked',{id:'unknown-old'}),'old');expect(row(db).active).toBe(1);
      expect((await validateAndCharge(bindings.DB,'kp_legacy')).ok).toBe(true);
    }finally{db.db.close();}
  });
  it('email failure persists and retry uses provider idempotency without duplicate sends',async()=>{
    const db=fresh(),bindings={...env(db),RESEND_API_KEY:'fake-review-only',RESEND_FROM:'test@example.invalid'};
    const send=vi.fn().mockResolvedValueOnce(new Response('',{status:503})).mockResolvedValue(new Response('{"id":"fake-id"}',{status:200}));
    vi.stubGlobal('fetch',send);
    try {
      await handlePolarEvent(bindings,event(),'active');await deliverPendingPolarEmails(bindings);
      expect((db.db.prepare('SELECT sent_at FROM license_email_outbox').get() as any).sent_at).toBeNull();
      db.db.exec('UPDATE license_email_outbox SET lease_until=0');
      await Promise.all([deliverPendingPolarEmails(bindings),deliverPendingPolarEmails(bindings)]);await deliverPendingPolarEmails(bindings);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0][1].headers['Idempotency-Key']).toBe(send.mock.calls[1][1].headers['Idempotency-Key']);
    }finally{vi.unstubAllGlobals();db.db.close();}
  });
  it('HTTP rejects invalid signatures and retries unmapped products instead of acknowledging failure',async()=>{
    const db=fresh(),bindings=env(db);
    try {
      const raw=JSON.stringify(event('subscription.active',{product_id:'unmapped'})),id='signed',ts=String(Math.floor(Date.now()/1000));
      const mac=createHmac('sha256',bindings.POLAR_WEBHOOK_SECRET).update(`${id}.${ts}.${raw}`).digest('base64');
      const request=(body:string)=>new Request('https://example.invalid/webhook/polar',{method:'POST',headers:{'webhook-id':id,'webhook-timestamp':ts,'webhook-signature':`v1,${mac}`},body});
      expect((await worker.fetch(request(raw+' '),bindings as any)).status).toBe(401);
      expect((await worker.fetch(request(raw),bindings as any)).status).toBe(503);
      expect((db.db.prepare('SELECT COUNT(*) n FROM webhook_events').get() as any).n).toBe(0);
    }finally{db.db.close();}
  });
});
