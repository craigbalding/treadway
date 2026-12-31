'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
let playwright;try{playwright=require(process.env.RECORDER_PLAYWRIGHT||'playwright');}catch(_){}
if(!playwright&&process.env.RECORDER_REQUIRE_BROWSER)throw new Error('Playwright required');
async function until(check,label){const end=Date.now()+20000;do{const value=await check();if(value)return value;await new Promise(r=>setTimeout(r,40));}while(Date.now()<end);throw new Error('HTTP capture fixture timed out: '+label);}

test('real extension exports unmasked HTTP pairs across origins with WebSocket capture disabled',
 {skip:!playwright,timeout:120000},async t=>{
 const directory=process.env.RECORDER_HTTP_ARTIFACT||fs.mkdtempSync(path.join(os.tmpdir(),'treadway-http-'));
 fs.mkdirSync(directory,{recursive:true});
 const profile=path.join(directory,'profile'),downloads=path.join(directory,'downloads');
 fs.mkdirSync(path.join(profile,'Default'),{recursive:true});fs.mkdirSync(downloads,{recursive:true});
 fs.writeFileSync(path.join(profile,'Default','Preferences'),JSON.stringify({download:{default_directory:downloads,prompt_for_download:false,directory_upgrade:true}}));
 const sentinel='SYNTHETIC_CONFIGURED_API_KEY',binary=Buffer.from([0,255,7,...Buffer.from(sentinel)]),requests=[];
 const handler=async(req,res)=>{
  requests.push({url:req.url,headers:req.headers});
  if(req.headers.origin)res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
  res.setHeader('Access-Control-Allow-Headers','Authorization,Content-Type');res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
  if(req.url==='/redirect'){res.writeHead(302,{Location:'/final','Set-Cookie':'RedirectToken=unmasked; Path=/'});res.end();return;}
  if(req.url==='/binary'){res.writeHead(200,{'Content-Type':'application/octet-stream'});res.end(binary);return;}
  if(['/echo','/final'].includes(req.url)){
   let body='';for await(const chunk of req)body+=chunk;
   res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'ReplyToken='+sentinel+'; Path=/'});
   res.end(JSON.stringify({password:'unmasked',key:sentinel,received:body,unicode:'café 😀'}));return;
  }
  res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><title>Owned HTTP fixture</title><link rel="icon" href="data:,"><p>Owned HTTP fixture</p>');
 };
 const server=http.createServer(handler),support=http.createServer(handler);
 await Promise.all([new Promise(r=>server.listen(0,'127.0.0.1',r)),new Promise(r=>support.listen(0,'127.0.0.1',r))]);
 const origin='http://127.0.0.1:'+server.address().port,supportOrigin='http://127.0.0.1:'+support.address().port;
 let context,complete=false;
 t.after(async()=>{await context?.close();for(const s of [server,support]){s.closeAllConnections();await new Promise(r=>s.close(r));}if(!complete)t.diagnostic('Retained fixture: '+directory);});
 context=await playwright.chromium.launchPersistentContext(profile,{
  headless:true,channel:'chromium',chromiumSandbox:true,
  ...(process.env.RECORDER_CHROMIUM_BIN?{executablePath:process.env.RECORDER_CHROMIUM_BIN}:{}),
  ...(process.env.HTTP_PROXY?{proxy:{server:process.env.HTTP_PROXY,bypass:'127.0.0.1,localhost'}}:{}),
  args:['--disable-extensions-except='+path.resolve(__dirname,'..'),'--load-extension='+path.resolve(__dirname,'..')],
 });
 const control=await context.browser().newBrowserCDPSession();await control.send('Browser.setDownloadBehavior',{behavior:'default'});await control.detach();
 const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
 const persona={id:'owned-member',role:'member',label:'Owned member',facts:{given_name:'Riley'}};
 await worker.evaluate(({persona,sentinel})=>chrome.storage.local.set({captureStorage:'downloads',settings:{safeyoloMode:'off',captureWebSockets:false,recordSecrets:false,llmKey:sentinel},personaText:JSON.stringify({personas:[persona]})}),{persona,sentinel});
 await context.addCookies([{name:'Session',value:sentinel,url:origin}]);
 const app=await context.newPage();await app.goto(origin);
 const panel=await context.newPage();await panel.goto('chrome-extension://'+new URL(worker.url()).host+'/sidepanel.html');
 const errors=[];panel.on('pageerror',error=>errors.push(error.message));
 const started=await panel.evaluate(persona=>chrome.runtime.sendMessage({kind:'start',persona,journeyName:'Owned cross-origin registration'}),persona);
 assert.equal(started.error,undefined,started.error);const run=started.contextFields.run;
 await worker.evaluate(url=>fetch(url+'/extension-generated').then(response=>response.text()),supportOrigin);
 await app.evaluate(async({supportOrigin,sentinel})=>{
  await fetch('/echo',{method:'POST',headers:{Authorization:'Bearer '+sentinel,'Content-Type':'application/x-www-form-urlencoded'},body:'password=unmasked&apiKey='+sentinel}).then(r=>r.text());
  await fetch(supportOrigin+'/echo',{method:'POST',headers:{Authorization:'Bearer '+sentinel,'Content-Type':'application/json'},body:JSON.stringify({secret:sentinel})}).then(r=>r.text());
  await fetch('/binary').then(r=>r.arrayBuffer());await fetch('/redirect').then(r=>r.text());
 },{supportOrigin,sentinel});
 const captured=await until(async()=>{
  const result=await worker.evaluate(run=>httpStore.recording(run),run);
  return result.pairs.some(p=>p.capture.flow.full_url===origin+'/final')&&result.pairs.some(p=>p.capture.flow.full_url===supportOrigin+'/echo'&&p.capture.flow.method==='POST')?result:null;
 },'all response bodies');
 const post=captured.pairs.find(p=>p.capture.flow.full_url===origin+'/echo');
 assert(!captured.pairs.some(pair=>pair.capture.flow.full_url.includes('/extension-generated')));
 assert.equal(post.capture.request_body.body_text,'password=unmasked&apiKey='+sentinel);
 assert(post.capture.flow.request_headers_json.some(([name,value])=>name.toLowerCase()==='authorization'&&value==='Bearer '+sentinel));
 assert(post.capture.flow.request_headers_json.some(([name,value])=>name.toLowerCase()==='cookie'&&value.includes('Session='+sentinel)));
 assert(post.capture.flow.response_headers_json.some(([name,value])=>name.toLowerCase()==='set-cookie'&&value.includes(sentinel)));
 assert(JSON.parse(post.capture.response_body.body_text).key===sentinel);
 const bin=captured.pairs.find(p=>p.capture.flow.full_url===origin+'/binary');
 assert.deepEqual(Buffer.from(bin.capture.response_body.body_base64,'base64'),binary);
 const redirect=captured.pairs.find(p=>p.capture.flow.full_url===origin+'/redirect');
 assert.equal(redirect.capture.flow.status_code,302);assert.equal(redirect.capture.response_body.capture_state,'uncaptured');
 // The existing owned-worker transport exports the same unmasked packets.
 const {openHttpOutput}=await import('../lib/http-output.mjs');
 const output=openHttpOutput(path.join(directory,'handoff','live'),{generation:'owned-generation',extensionId:new URL(worker.url()).host});
 const page=await worker.evaluate(()=>globalThis.treadwayReadHttpPairs({after:0,limit:100}));output.append(page);
 const index=JSON.parse(fs.readFileSync(path.join(directory,'handoff','live','index.json')));
 assert.equal(index.entries.length,captured.pairs.length);
 assert(index.entries.every(row=>fs.statSync(path.join(directory,'handoff','live',row.key+'.json')).mode%512===384));
 await panel.locator('#stop').click();
 const saved=path.join(downloads,'Treadway','journeys',run+'.json');
 await until(()=>fs.existsSync(saved),'recording download');
 await until(async()=>!(await panel.evaluate(()=>chrome.runtime.sendMessage({kind:'status'}))).finished,'confirmed save');
 fs.copyFileSync(saved,path.join(directory,'recording.json'));
 const recording=JSON.parse(fs.readFileSync(path.join(directory,'recording.json')));
 assert.equal(recording.httpCapture.schema,'treadway.http-capture/1');
 assert.deepEqual(recording.httpCapture.pairs,JSON.parse(JSON.stringify(captured.pairs)));
 assert(recording.httpCapture.pairs.some(p=>JSON.stringify(p).includes(sentinel)));
 assert.deepEqual(errors,[]);
 // A separate low-budget store handle evicts whole pairs, never masks/truncates them.
 await worker.evaluate(async()=>{
  const cache=TreadwayHttpStore.createStore(undefined,{maxBytes:200});
  await cache.append({schema:'owned',id:'cache-one',payload:'x'.repeat(80)});
  await cache.append({schema:'owned',id:'cache-two',payload:'y'.repeat(80)});
  const page=await cache.read({after:0});
  if(page.pairs.length!==1||page.pairs[0].pair.id!=='cache-two'||!page.evicted||!page.gaps.length)throw new Error('Cache retention failed');
 });
 fs.writeFileSync(path.join(directory,'receipt.json'),JSON.stringify({status:'passed',pairs:captured.pairs.length,unmasked:true,binary_exact:true,all_origins:true,websockets_disabled:true,export_verified:true,whole_pair_eviction:true,requests:requests.length},null,2));
 complete=true;
});
