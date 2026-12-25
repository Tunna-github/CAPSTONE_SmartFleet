// Requires `npm ci` in the frontend. Uses generated demo credentials locally.
import { chromium } from '../FrontEnd for SmartFleet/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const root=path.resolve(import.meta.dirname,'..');
const config=Object.fromEntries(fs.readFileSync(path.join(root,'.env'),'utf8').trim().split(/\r?\n/).map(l=>l.split('=')));
const base=process.argv[2]||`http://127.0.0.1:${config.WEB_PORT||8080}`;
const trackedRobot=process.argv.find(arg=>arg.startsWith('--robot-code='))?.split('=')[1]||'R01';
const output=process.env.SMARTFLEET_EVIDENCE_DIR||path.join(root,'test-results','simulation');
fs.mkdirSync(output,{recursive:true});
const login=await fetch(base+'/api/v1/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({usernameOrEmail:'operator',password:config.DEMO_OPERATOR_PASSWORD})});
if(!login.ok) throw Error('Demo login failed: '+login.status);
const session=await login.json();
const browser=await chromium.launch({channel:'msedge',headless:true});
const errors=[],failed=[],sockets=[];
let sessionRequests=0;
try {
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addInitScript(session=>{
    localStorage.setItem('smartfleet_access_token',session.accessToken);
    localStorage.setItem('smartfleet_user',JSON.stringify(session.user));
  },session);
  const page=await context.newPage();
  page.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/api/v1/simulation/session')sessionRequests++;});
  page.on('pageerror',e=>errors.push(e.stack||e.message));
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,300));});
  page.on('response',r=>{if(r.status()>=400){const failure={url:r.url().split('?')[0],status:r.status()};failed.push(failure);console.log('HTTP failure',JSON.stringify(failure));}});
  page.on('websocket',ws=>{
    const s={url:ws.url().split('?')[0],received:0,sent:[]};sockets.push(s);
    ws.on('framereceived',()=>s.received++);ws.on('framesent',f=>s.sent.push(String(f.payload).slice(0,100)));
    ws.on('socketerror',e=>errors.push(String(e)));
  });
  await page.goto(base+'/simulation');
  await page.locator(`[data-robot-code="${trackedRobot}"]`).waitFor();
  await page.screenshot({path:path.join(output,'map-2d.png'),fullPage:true});
  let motion;
  if(process.argv.includes('--motion')) {
    const marker=page.locator(`[data-robot-code="${trackedRobot}"] .ops-robot-body`);
    const position=()=>marker.evaluate(r=>{
      const bounds=r.getBoundingClientRect();
      return {x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2};
    });
    const start=await position();
    for(let i=0;i<60;i++) {
      await page.waitForTimeout(1000);const current=await position();
      if(Math.hypot(current.x-start.x,current.y-start.y)>2) {motion={start,current};break;}
    }
    assert.ok(motion,'Map robot marker must move with the measured Webots position');
    const status=await page.getByLabel('Live robot status').innerText();
    assert.match(status,/Battery (?:\d+(?:\.\d+)?|\?)%/);
    await page.screenshot({path:path.join(output,'map-2d-moving.png'),fullPage:true});
  }
  await page.getByRole('button',{name:'Transport tasks',exact:true}).click();
  await page.getByRole('heading',{name:'Transport Task Management',exact:true}).waitFor();
  await page.getByRole('button',{name:'Live tracking & handover',exact:true}).click();
  await page.getByLabel('Live QR robot map').waitFor();
  await page.locator(`[data-robot-code="${trackedRobot}"]`).waitFor();
  await page.getByRole('button',{name:'Switch to Light',exact:true}).click();
  await page.screenshot({path:path.join(output,'operations-light.png'),fullPage:true});

  const second=await browser.newContext({viewport:{width:1280,height:900}});
  await second.addInitScript(session=>{
    localStorage.setItem('smartfleet_access_token',session.accessToken);
    localStorage.setItem('smartfleet_user',JSON.stringify(session.user));
  },session);
  const secondPage=await second.newPage();
  secondPage.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/api/v1/simulation/session')sessionRequests++;});
  await secondPage.goto(base+'/simulation');
  await secondPage.getByLabel('Live QR robot map').waitFor();
  await secondPage.locator(`[data-robot-code="${trackedRobot}"]`).waitFor();
  assert.equal(await page.locator('iframe').count(),0);
  assert.equal(await secondPage.locator('iframe').count(),0);
  assert.equal(sessionRequests,0);
  assert.ok(sockets.some(s=>s.url.includes('/hubs/robots')&&s.received>0),'Tracking should receive live SignalR frames');
  assert.deepEqual(errors,[]);assert.deepEqual(failed,[]);
  const result={errors,failed,sockets,independentTrackingSessions:2,sessionRequests,motion};
  console.log(JSON.stringify(result,null,2));
  fs.writeFileSync(path.join(output,'browser-check.json'),JSON.stringify(result,null,2));
} finally {await browser.close();}
