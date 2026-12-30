// Run in the Sylvia_Eatery folder, with enrolled, signed-in synthetic emulators only.
// No arguments checks prerequisites. --record runs the real synthetic demonstration.
import {spawnSync,spawn} from 'node:child_process';
import {readdirSync,existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,statSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
const env=process.env, root=process.cwd(), pkg='ph.sylvias.eatery';
const base='C:\\SylviaEateryAndroid\\Presentation-Redesign';
const script=path.join(root,'scripts','start-item7-recording.ps1');
const names={Admin:'Medium_Phone_API_37.0',Employee:'Sylvia_Employee_API_37'};
let out,adb,serial,browser,page,port,chromium,manifest=[],shift,role;
function run(cmd,args,soft=false){
 const result=spawnSync(cmd,args,{encoding:'utf8',windowsHide:true,timeout:18000,maxBuffer:6000000});
 if(!soft && result.status!==0)throw Error(path.basename(cmd)+' failed ('+args[0]+'). Check Docker, Android and the project folder.');
 return (result.stdout||'').trim();
}
const device=(...args)=>run(adb,['-s',serial,...args]);
const shell=(...args)=>device('shell',...args);
const sql=q=>run('docker',['exec','supabase_db_sylvias-eatery','psql','-U','postgres','-d','postgres','-XAt','-v','ON_ERROR_STOP=1','-c',q]);
const staff=" from public.attendance_shifts s join public.employees e on e.id=s.employee_id join public.profiles p on p.id=e.profile_id where p.display_name='Marites Santos'";
function shifts(){
 return JSON.parse(sql("select coalesce(json_agg(json_build_object('id',s.id,'version',s.record_version,'start',s.clock_in_at,'end',s.clock_out_at,'confirmed',exists(select 1 from public.attendance_confirmations c where c.shift_id=s.id and c.shift_record_version=s.record_version and c.invalidated_at is null))), '[]')"+staff));
}
function stock(){
 const result=sql("select b.quantity from public.stock_balances b join public.products p on b.product_id=p.id where p.name='Kopiko Black 30g'");
 assert(/^\d+(\.0+)?$/.test(result),'Expected one counted Kopiko Black 30g in the demo database.');
 return Number(result);
}
function check(){
 assert(existsSync(script),'Open PowerShell in the Sylvia_Eatery project folder.');
 chromium=createRequire(path.join(root,'package.json'))('@playwright/test').chromium;
 env.ANDROID_HOME ||= env.ANDROID_SDK_ROOT || path.join(env.LOCALAPPDATA,'Android','Sdk');
 adb=path.join(env.ANDROID_HOME,'platform-tools','adb.exe');
 const avds=run(path.join(env.ANDROID_HOME,'emulator','emulator.exe'),['-list-avds']).split(/\r?\n/);
 for(const name of Object.values(names))assert(avds.includes(name),'Missing emulator '+name);
 assert.equal(sql("select count(*) from public.profiles where display_name='Marites Santos'"),'1','Expected one synthetic Marites Santos.');
 console.log('Prerequisites OK. Kopiko on hand:',stock(), 'Open Marites shifts:',shifts().filter(s=>!s.end).length);
}
const btn=(scope,name)=>scope.getByRole('button',{name,exact:true});
const link=(scope,name)=>scope.getByRole('link',{name,exact:true});
const main=()=>page.locator('main');
async function tap(item,ms=1150){
 await item.waitFor({state:'visible'});
 await item.evaluate(el=>{if(el.closest('main')&&el.getBoundingClientRect().bottom>innerHeight-98)el.scrollIntoView({block:'center',behavior:'instant'});});
 await item.click();await wait(ms);
}
const tab=name=>tap(link(page.getByRole('navigation',{name:'Mobile'}),name));
async function input(label,value){
 const item=page.getByLabel(label,{exact:true});
 await item.waitFor();
 // Use ordinary React input events without focusing the field or displaying clipboard suggestions.
 await item.evaluate((el,v)=>{
  el.scrollIntoView({block:'nearest'});
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,v);
  el.dispatchEvent(new Event('input',{bubbles:true}));
 },value);
 await wait(850);assert.equal(await item.inputValue(),value,'Field rejected '+label);
}
async function scroll(y){
 await page.evaluate(y=>document.querySelector('.sylvia-android-shell')?.scrollTo({top:y,behavior:'smooth'}),y);
 await wait(1750);
}
async function until(fn,why,ms=23000){
 const end=Date.now()+ms;
 do {const v=await fn();if(v)return v;await wait(750)}while(Date.now()<end);
 throw Error(why);
}
async function close(){
 if(browser)await browser.close().catch(()=>{});
 if(port)run(adb,['-s',serial,'forward','--remove','tcp:'+port],true);
 browser=page=port=null;
}
async function safe(){
 assert(/mCurrentFocus=.*ph\.sylvias\.eatery/.test(shell('dumpsys','window','windows'))||/ResumedActivity.*ph\.sylvias\.eatery/.test(shell('dumpsys','activity','activities')),'Unlock the emulator and keep Sylvia’s Eatery in front.');
 assert(!/mInputShown=true/.test(shell('dumpsys','input_method')),'Close keyboard before recording.');
 assert(!await page.locator('input[type=password]').count()&&!/enroll|login/.test(new URL(page.url()).pathname),'Sign in before recording.');
 assert(!/this phone is offline|^offline$/im.test(await page.locator('body').innerText()),'Phone offline. Check your recording services.');
}
function emulatorRows(devices){
 return devices.split(/\r?\n/).map(line=>line.match(/^(emulator-\d+)\s+(\S+)/)).filter(Boolean)
   .map(([,id,state])=>({id,state}));
}
async function preparePhone(wanted){
 const list=()=>emulatorRows(run(adb,['devices']));
 const identify=id=>run(adb,['-s',id,'emu','avd','name'],true).split(/\r?\n/)[0].trim();
 const other=wanted===names.Admin?names.Employee:names.Admin;
 const phones=list();
 assert(phones.length<=1,'Leave only the required recording emulator running.');
 if(phones.length&&phones[0].state==='device'&&identify(phones[0].id)===other){
  console.log('Waiting for',other,'to finish shutting down.');
  run(adb,['-s',phones[0].id,'emu','kill']);
  await until(()=>list().length===0,'Close the previous emulator in Device Manager.',60000);
  await wait(8000);
 }
 let launchError='';
 if(!list().length){
  console.log('Starting',wanted,'without loading a snapshot. App data stays in place.');
  const child=spawn(path.join(env.ANDROID_HOME,'emulator','emulator.exe'),['-avd',wanted,'-no-snapshot-load'],{detached:true,stdio:'ignore',windowsHide:false});
  child.on('error',err=>{launchError=err.message});
  child.unref();
 }
 console.log('Waiting up to 4 minutes. If the phone does not appear, start',wanted,'from Android Studio Device Manager. Do not wipe data.');
 let report=0;
 await until(async()=>{
  if(launchError)throw Error(launchError);
  const rows=list();
  assert(rows.length<=1,'Multiple emulators detected. Keep just '+wanted+' running.');
  const phone=rows[0];
  let status=phone?.state||'not listed';
  if(status==='device'){
   const name=identify(phone.id);
   if(name===other)throw Error('Wrong emulator. Start '+wanted+' in Device Manager.');
   status=name===wanted?'Android booting':'checking emulator identity';
   if(name===wanted&&run(adb,['-s',phone.id,'shell','getprop','sys.boot_completed'],true)==='1'
    &&/activity:\s*found/i.test(run(adb,['-s',phone.id,'shell','service','check','activity'],true)))return true;
  }
  if(Date.now()>report){console.log(wanted,status);report=Date.now()+15000}
  await wait(1100);
 },'Start '+wanted+' using Cold Boot in Device Manager, unlock it and retry the interrupted phase.',240000);
}
async function switchTo(next){
 await close();role=next;
 console.log('Starting',role,'... Keep the emulator unlocked.');
 await preparePhone(names[role]);
 const r=spawnSync('powershell.exe',['-NoProfile','-File',script,'-Phone',role.toLowerCase()],{stdio:'inherit',timeout:420000});
 assert.equal(r.status,0,'Startup helper failed.');
 const list=run(adb,['devices']).split(/\r?\n/).filter(x=>/^emulator-\d+\s+device\b/.test(x));
 assert.equal(list.length,1,'Keep just one recording emulator open.');
 serial=list[0].split(/\s/)[0];assert.equal(device('emu','avd','name').split(/\r?\n/)[0].trim(),names[role]);
 shell('input','keyevent','KEYCODE_WAKEUP');
 shell('am','start','-W','-n',pkg+'/.MainActivity');await wait(2500);
 await until(async()=>{
   const pid=run(adb,['-s',serial,'shell','pidof',pkg],true).split(/\s/)[0];if(!pid)return;
   port=device('forward','tcp:0','localabstract:webview_devtools_remote_'+pid);
   try {
    browser=await chromium.connectOverCDP('http://127.0.0.1:'+port,{timeout:4000});
    page=browser.contexts()[0]?.pages()[0];if(page)return true;
   }catch{}
   await close();
 },'Unable to connect to the debug app.');
 page.setDefaultTimeout(11000);
 const home=link(page.getByRole('navigation',{name:'Mobile'}),'Home');
 await until(async()=>{
  const body=await page.locator('body').innerText({timeout:2500}).catch(()=>'');
  if(/Enroll this phone|Waiting for administrator approval|Sign in to manage/i.test(body))throw Error('Open the enrolled '+role+' Home first. Check local connectivity and sign-in.');
  return await home.isVisible()&&!/Opening this phone|Loading shop records/i.test(body);
 },'Unlock the '+role+' phone, sign in and open Home.',35000);await wait(1600);
 await safe();await tab('Home');
 await page.locator('.shop-actions').waitFor();
 await page.locator('header').getByText(role,{exact:true}).first().waitFor();
 await main().locator('h1').filter({hasText:role==='Admin'?/Sylvia/i:/Marites/i}).first().waitFor();
 await page.locator(role==='Admin'?'.shop-greeting':'.shop-shift').waitFor();
 await scroll(0);await safe();
}
function probe(file){
 const b=readFileSync(file);
 assert(b.length>8000&&b.toString('ascii',4,8)==='ftyp'&&b.includes(Buffer.from('moov'))&&b.includes(Buffer.from('mdat')),'Incomplete MP4');
 const r=spawnSync('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height:format=duration','-of','json',file],{encoding:'utf8',timeout:15000});
 if(r.error?.code==='ENOENT')return null;
 assert.equal(r.status,0,'ffprobe failed.');
 const j=JSON.parse(r.stdout),v=j.streams[0],seconds=Number(j.format.duration);
 assert(v.height>v.width&&seconds>2,'Expected a portrait video over two seconds.');
 return seconds;
}
async function clip(name,action,hold=2600){
 const file=name+'.mp4', dest=path.join(out,file), tmp=dest+'.partial.mp4';
 assert(!existsSync(dest)&&!existsSync(tmp),'This take already exists.');
 await safe();
 const active=()=>run(adb,['-s',serial,'shell','pidof','screenrecord'],true);
 assert(!active(),'Another screen recording is running.');
 console.log('Recording',file);
 const remote='/sdcard/sylvia-'+Date.now()+'.mp4';
 const child=spawn(adb,['-s',serial,'shell','screenrecord','--bit-rate','10000000','--time-limit','100',remote],{stdio:'ignore'});
 let failed=false;child.on('error',()=>{failed=true});
 const pid=await until(()=>active(),'Screen recorder did not start.',8000);
 assert(/^\d+$/.test(pid)&&!failed,'Unexpected recorder process.');
 const start=Date.now();
 try {
  await wait(1550);await action();await wait(hold);await safe();
  assert(Date.now()-start<96000&&active()===pid,'Clip ran too long or stopped.');
 }finally{
  if(active()===pid)run(adb,['-s',serial,'shell','kill','-2',pid],true);
  await until(()=>active()!==pid,'Recorder did not stop.',14000);
  await wait(600);
  if(Date.now()-start>2000)run(adb,['-s',serial,'pull',remote,tmp],true);
  if(existsSync(tmp))run(adb,['-s',serial,'shell','rm','-f',remote],true);
 }
 const seconds=probe(tmp);renameSync(tmp,dest);
 manifest.push({file,bytes:statSync(dest).size,seconds});
 writeFileSync(path.join(out,'clips.json'),JSON.stringify(manifest,null,2));
 console.log('Saved',file,seconds?seconds.toFixed(1)+'s':'(container check only)');
}
async function adminIntro(){
 await switchTo('Admin');
 await clip('01-administrator-home',async()=>{await scroll(240);await scroll(0)});
 await clip('02-product-browsing-and-search',async()=>{
  await tab('Products');await page.locator('.sylvia-product-grid a').first().waitFor();
  await scroll(360);await scroll(0);await input('Search products','Piattos');
  await page.locator('.sylvia-product-grid a').filter({hasText:'Piattos Cheese 40g'}).waitFor();
 });
 await clip('03-product-details',async()=>{
  await tap(page.locator('.sylvia-product-grid a').filter({hasText:'Piattos Cheese 40g'}));
  await page.locator('.shop-detail').waitFor();await scroll(150);await scroll(0);
 });
 await clip('04-product-photo-options-and-new-product',async()=>{
  await tap(btn(main(),/^(Edit photo|Add photo)$/));
  const sheet=page.getByRole('dialog');
  await sheet.waitFor();await wait(1400);
  const original=btn(sheet,'Use original photo');
  if(await original.isVisible()){
   await tap(original);await btn(sheet,'Save photo').waitFor();await wait(1500);
   await tap(btn(sheet,'Cancel preview'));
  }
  await tap(btn(sheet,'Close'));await tab('More');await tap(link(main(),'New product'));
  await page.locator('.shop-photo-target').waitFor();
 });
 await clip('05-price-checking',async()=>{
  await tab('Price');await input('Find a product','Kopiko');
  await tap(btn(main(),/Kopiko Black 30g/i));
  await page.locator('.shop-price-card').filter({hasText:/Kopiko Black 30g/i}).waitFor();
 },3700);
 await clip('06-inventory-and-stock-management',async()=>{
  await tab('Stock');await tap(main().getByRole('link',{name:/Count stock/i}));
  await chooseStock();await scroll(240);
 });
}
async function chooseStock(){
 await input('Find a stock product','Kopiko');
 await tap(btn(page.getByRole('listbox'),/Kopiko Black 30g/i));
}
function newShift(before,rows){
 const fresh=rows.filter(s=>!before.has(s.id));
 assert(fresh.length<=1,'Multiple new shifts. Stop and review Attendance.');
 return fresh[0];
}
function saveShift(){writeFileSync(path.join(out,'take.json'),JSON.stringify(shift))}
function sameRecord(a,b){return a&&b&&a.id===b.id&&a.version===b.version&&a.start===b.start&&a.end===b.end}
async function employee(){
 await switchTo('Employee');
 const old=shifts();
 assert(old.every(s=>s.end),'An existing Marites shift is open. Review it manually. No automatic clock-out.');
 const before=new Set(old.map(s=>s.id));
 const card=page.locator('.shop-shift');
 await btn(card,'Clock in').waitFor();
 // A static screen can yield only one encoded frame on Android.
 await clip('07-employee-home',async()=>{
  await wait(1300);await tab('Attendance');await tab('Home');await btn(card,'Clock in').waitFor();
 });
 await clip('08-employee-clock-in',async()=>{
  await tap(btn(card,'Clock in'));await btn(card,'Start break').waitFor();
 });
 shift=await until(()=>newShift(before,shifts()),'Clock-in not verified. Check Attendance before retrying.');
 assert(!shift.end&&!shift.confirmed,'Unexpected new shift state.');saveShift();
 console.log('Off camera: waiting 65 seconds for real worked time.');
 for(let i=0;i<5;i++){await wait(13000);shell('input','keyevent','KEYCODE_WAKEUP')}
 await clip('09-start-and-end-break',async()=>{
  await tap(btn(card,'Start break'));await btn(card,'End break').waitFor();await wait(2200);
  await tap(btn(card,'End break'));await btn(card,'Start break').waitFor();
 });
 const prior=stock();
 await clip('10-employee-receiving-stock',async()=>{
  await tap(link(page.locator('.shop-actions'),'Receive stock'));await chooseStock();
  await input('Quantity to add','1');await input('Note','Presentation receive');
  await page.locator('.shop-after').waitFor();
  await scroll(370);
  assert.equal(stock(),prior,'Stock changed during take.');
  await tap(btn(main(),'Receive stock'));
  await tap(btn(page.getByRole('dialog'),'Receive stock'));
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await until(()=>stock()===prior+1,'Receipt unverified. Check stock before repeating anything.');
  console.log('Verified Kopiko',prior,'->',prior+1);
  await scroll(0);
 });
 await tab('Home');
 await clip('11-clock-out-and-awaiting-confirmation',async()=>{
  assert(shifts().some(s=>s.id===shift.id&&!s.end),'Current shift mismatch.');
  await tap(btn(card,'Clock out'));
  await card.filter({hasText:/Awaiting confirmation/i}).waitFor({timeout:25000});
  await wait(1300);await tab('Attendance');
 });
 const done=await until(()=>shifts().find(s=>s.id===shift.id&&s.end),'New shift not synced.');
 assert(!done.confirmed&&done.start===shift.start,'Unexpected shift change.');
 shift=done;saveShift();
}
const dateLabel=t=>new Intl.DateTimeFormat('en-PH',{timeZone:'Asia/Manila',dateStyle:'medium',timeStyle:'short'}).format(new Date(t));
const norm=s=>s.replace(/\s+/g,' ').trim().toLowerCase();
function validateTarget(rows,target){
 assert(target?.end,'Incomplete shift.');
 const exact=rows.filter(s=>sameRecord(s,target));
 assert.equal(exact.length,1,'Shift ID or version changed. Refusing confirmation.');
 const matches=rows.filter(s=>s.end&&dateLabel(s.start)===dateLabel(target.start)&&dateLabel(s.end)===dateLabel(target.end));
 assert.equal(matches.length,1,'Ambiguous shift times. Refusing confirmation.');
 return exact[0];
}
async function row(status){
 const items=main().locator('li[data-shift="'+status+'"]');
 const strings=await items.allInnerTexts();
 const ids=strings.map((t,i)=>[norm(t),i]).filter(([t])=>['Marites Santos',dateLabel(shift.start),dateLabel(shift.end)].every(v=>t.includes(norm(v))));
 return ids.length===1?items.nth(ids[0][1]):null;
}
function permitted(data,target){
 return !!target?.end&&data?.p_shift_id===target.id&&Number(data.p_record_version)===Number(target.version);
}
async function confirmation(){
 await switchTo('Admin');
 if(validateTarget(shifts(),shift).confirmed){
  console.log('This exact shift is already confirmed. No second confirmation.');return;
 }
 const mask='**/rest/v1/rpc/confirm_attendance_shift*';
 let sent=false;
 await page.route(mask,async route=>{
  const req=route.request();
  if(req.method()==='OPTIONS')return route.continue();
  let body;try{body=req.postDataJSON()}catch{}
  if(sent||req.method()!=='POST'||!permitted(body,shift))return route.abort();
  sent=true;return route.continue();
 });
 await clip('12-administrator-attendance-confirmation',async()=>{
  await tab('More');await tap(link(main(),'Confirm attendance'));
  const target=await until(()=>row('awaiting'),'New shift not visible. No older shift was selected.',18000);
  await target.evaluate(el=>el.scrollIntoView({block:'center',behavior:'smooth'}));
  await wait(2600);
  assert(!validateTarget(shifts(),shift).confirmed,'Already confirmed.');
  const fresh=await row('awaiting');assert(fresh,'Shift changed.');
  await tap(btn(fresh,'Confirm this shift'));
  await until(()=>validateTarget(shifts(),shift).confirmed,'Confirmation not verified. Check Attendance.');
  await until(()=>row('confirmed'),'Confirmation saved, but refresh not visible.');
 },3500);
 await page.unroute(mask);
}
async function finish(){
 await confirmation();
 await switchTo('Employee');
 await page.locator('.shop-shift[data-state=confirmed]').waitFor({timeout:25000});
 await clip('13-employee-confirmed-attendance',async()=>{
  await wait(1800);await tab('Attendance');
  await until(()=>row('confirmed'),'Confirmed history missing.');
 });
 await switchTo('Admin');
 await clip('14-final-administrator-dashboard',async()=>{await wait(1700);await scroll(260);await scroll(0)},3500);
}
function resumeIntro(folder){
 assert(/^take-[0-9TZ-]+$/.test(folder||''),'Supply the original take folder name.');
 const dir=path.join(base,folder);
 const files=readdirSync(dir);
 assert(!files.includes('take.json')&&!files.some(f=>/^(0[7-9]|1[0-4])-/.test(f)),'Employee work already started. Do not repeat stock or attendance.');
 const rows=JSON.parse(readFileSync(path.join(dir,'clips.json'),'utf8'));
 assert(Array.isArray(rows)&&rows.length===6,'Expected six saved intro clips.');
 for(const [i,entry] of rows.entries()){
  assert(/^0[1-6]-[a-z0-9-]+\.mp4$/.test(entry.file)&&entry.file.startsWith('0'+(i+1)+'-'),'Unexpected clip name or sequence.');
  const file=path.join(dir,entry.file);
  assert.equal(statSync(file).size,entry.bytes,'A saved clip has changed.');
  probe(file);
 }
 return {dir,rows};
}
async function runTake(){
 const mode=process.argv[2]||'--check';
 
 assert(['--check','--record','--intro','--finish','--resume'].includes(mode),'Use --check, --record, --intro, --resume or --finish.');
 check();
 if(mode==='--check'){console.log('No recording or writes. Use --resume TAKE for an interrupted intro or --record for a new demo.');return}
 if(mode==='--finish'){
  assert(/^take-[0-9TZ-]+$/.test(process.argv[3]||''),'Supply the previous take folder name.');
  shift=JSON.parse(readFileSync(path.join(base,process.argv[3],'take.json'),'utf8'));
  validateTarget(shifts(),shift);
 }
 if(mode==="--record"||mode==="--resume")assert(shifts().every(s=>s.end),'Marites already has an open shift. Review Attendance first.');
 if(mode==='--resume'){
  const saved=resumeIntro(process.argv[3]);
  out=saved.dir;manifest=saved.rows;
  console.log('Verified clips 01-06. Resuming with 07 in',out);
 }else{
 out=path.join(base,'take-'+new Date().toISOString().replace(/[:.]/g,'-'));
 mkdirSync(base,{recursive:true});mkdirSync(out);console.log('Output:',out);
 if(mode!=='--finish')await adminIntro();
 }
 if(mode==='--record'||mode==='--resume')await employee();
 if(mode!=='--intro')await finish();
 console.log('Finished',manifest.length,'clips in',out);
}
try{await runTake()}catch(error){
 console.error('STOP:',error.message?.split('\n')[0]||'Recording failed.');
 if(role)console.error('Phone:',role);
 if(out)console.error('Keep completed clips in',out,'and check attendance and stock before retrying.');
 process.exitCode=1;
}finally{await close()}
