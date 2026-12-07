require('dotenv').config();
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const WP_SESSIONS = ['wp6','wp7','wp8','wp9','wp10'];
const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const SESSION_DIR = process.env.SESSION_DIR || '/root/whatsapp-controler/sessions';
const APK_PATH = process.env.APK_PATH || './Spa message.apk';
const AUTO_START_WPS = String(process.env.AUTO_START_WPS || '').split(',').map(x=>x.trim().toLowerCase()).filter(x=>WP_SESSIONS.includes(x));

if (!BOT_TOKEN || !CHAT_ID) { console.error('Missing BOT_TOKEN or ADMIN_CHAT_ID'); process.exit(1); }

const USERS_FILE = process.env.USERS_FILE || path.join(__dirname, 'users.json');
function readUsers(){
  try { const data=JSON.parse(fs.readFileSync(USERS_FILE,'utf8')); return Object.fromEntries(WP_SESSIONS.map(w=>[w, data[w] && typeof data[w]==='object' ? data[w] : {}])); }
  catch (_) { return Object.fromEntries(WP_SESSIONS.map(w=>[w,{}])); }
}
let saveQueue=Promise.resolve();
function saveUsers(){
  const snapshot=JSON.stringify(users,null,2);
  saveQueue=saveQueue.then(async()=>{ const tmp=USERS_FILE+'.tmp'; await fs.promises.writeFile(tmp,snapshot,{mode:0o600}); await fs.promises.rename(tmp,USERS_FILE); }).catch(e=>console.error('User data save failed:',e.message));
  return saveQueue;
}
const users = readUsers();
const sockets = Object.fromEntries(WP_SESSIONS.map(w=>[w,null]));
const connected = Object.fromEntries(WP_SESSIONS.map(w=>[w,false]));
const starting = Object.fromEntries(WP_SESSIONS.map(w=>[w,false]));
const qrSent = Object.fromEntries(WP_SESSIONS.map(w=>[w,false]));
let totalApkSent=0, totalApkFailed=0;
let apkBuffer=null;
let telegramOffset=0;
let awaitingApkUpload=false;

function sessionPath(wp){ return path.join(SESSION_DIR,wp); }
function valid(wp){ return WP_SESSIONS.includes(wp); }
function loadApk(){
  if(apkBuffer) return apkBuffer;
  if(!fs.existsSync(APK_PATH)){ console.error('APK not found:',APK_PATH); return null; }
  apkBuffer=fs.readFileSync(APK_PATH); console.log('APK loaded:',APK_PATH); return apkBuffer;
}
async function telegram(text,replyMarkup=null){
  try{ const body={chat_id:CHAT_ID,text}; if(replyMarkup) body.reply_markup={inline_keyboard:replyMarkup}; await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,body); }
  catch(e){ console.log('Telegram error:',e.message); }
}
async function sendQR(qr,wp){
  const file=path.join('/tmp',`qr-${wp}.png`);
  try{
    await QRCode.toFile(file,qr);
    const form=new FormData(); form.append('chat_id',CHAT_ID); form.append('caption',`📱 ${wp.toUpperCase()} WhatsApp QR\n\nScan this QR to connect ${wp.toUpperCase()}.`); form.append('photo',fs.createReadStream(file));
    await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`,form,{headers:form.getHeaders()});
  }catch(e){ console.log(`${wp} QR error:`,e.message); }
  finally{ try{fs.unlinkSync(file);}catch(_){} }
}

async function startBot(wp){
  if(!valid(wp)||starting[wp]||sockets[wp]) return;
  starting[wp]=true; qrSent[wp]=false;
  try{
    await fs.promises.mkdir(sessionPath(wp),{recursive:true});
    const {state,saveCreds}=await useMultiFileAuthState(sessionPath(wp));
    const sock=makeWASocket({auth:state,browser:['Ubuntu','Chrome','20.0.04']});
    sockets[wp]=sock; sock.ev.on('creds.update',saveCreds);
    sock.ev.on('connection.update',async({connection,qr,lastDisconnect})=>{
      if(qr && !qrSent[wp] && !connected[wp]){ qrSent[wp]=true; qrcode.generate(qr,{small:true}); await sendQR(qr,wp); }
      if(connection==='open'){ connected[wp]=true; starting[wp]=false; qrSent[wp]=true; await telegram(`🟢 ${wp.toUpperCase()} WhatsApp Connected`); }
      if(connection==='close'){
        const code=lastDisconnect?.error?.output?.statusCode;
        connected[wp]=false; starting[wp]=false; sockets[wp]=null; qrSent[wp]=false;
        if(code!==DisconnectReason.loggedOut) setTimeout(()=>startBot(wp),3000); else await telegram(`🔴 ${wp.toUpperCase()} Logged Out`);
      }
    });
    sock.ev.on('messages.upsert',async({messages})=>{
      try{
        const msg=messages?.[0]; if(!msg?.message||msg.key?.fromMe) return;
        const from=msg.key?.remoteJid; if(!from) return;
        const store=users[wp];
        const text=(msg.message.conversation||msg.message.extendedTextMessage?.text||'').trim();
        const message=text.toLowerCase();
        if(!store[from]){ store[from]={step:1,apkSent:false,apkPending:false}; await saveUsers(); await sock.sendMessage(from,{text:'Hello Sir/Mam 😊\n\nPlease बताए aap kaunsi SPA service लेंगे ??? 💆‍♀️✨'}); return; }
        // Step 1: the next incoming message always triggers the application-info reply.
        if(store[from].step===1){
          store[from].step=2; await saveUsers();
          await sock.sendMessage(from,{text:'Sir, hamari application available hai 😊\n\nAap usko download kar lijiye — uske andar aapko sabhi tarah ki services mil jayengi, saath hi menu + Sex bhi available hai 📲📋\n\nAgar aap interested ho, to main aapko application bhej du?'});
          return;
        }
        // Step 2: whatever the user replies, send the latest APK without confirmation.
        if(store[from].step===2){
          if(store[from].apkSent){ store[from].step=3; await saveUsers(); return; }
          const apk=loadApk();
          if(!apk){ await sock.sendMessage(from,{text:'Application file abhi temporarily unavailable hai. Please baad mein try karein.'}); return; }
          let sent=false;
          for(let attempt=1;attempt<=3;attempt++){
            try{ await sock.sendMessage(from,{document:apk,mimetype:'application/vnd.android.package-archive',fileName:path.basename(APK_PATH)||'Spa message.apk'}); sent=true; break; }
            catch(e){ console.log(`${wp} APK attempt ${attempt} failed:`,e.message); if(attempt<3) await new Promise(r=>setTimeout(r,2000)); }
          }
          if(sent){
            store[from].apkSent=true; store[from].apkPending=false; store[from].step=3; totalApkSent++; await saveUsers();
            setTimeout(async()=>{ try{if(connected[wp] && sockets[wp]) await sockets[wp].sendMessage(from,{text:'Sir, have you downloaded the application? 😊'});}catch(e){console.log(`${wp} follow-up error:`,e.message);} },300000);
          }else{ store[from].apkPending=true; totalApkFailed++; await saveUsers(); }
          return;
        }
        // Once the APK was sent, later messages do not trigger another automatic APK.
      }catch(e){ console.log(`${wp} message error:`,e.message); }
    });
  }catch(e){ starting[wp]=false; sockets[wp]=null; console.log(`Failed ${wp}:`,e.message); await telegram(`❌ Failed to start ${wp.toUpperCase()}: ${e.message}`); }
}

async function logoutWP(wp){
  if(!valid(wp)) throw new Error('Invalid WP');
  starting[wp]=true; connected[wp]=false; qrSent[wp]=false;
  try{ await sockets[wp]?.logout(); }catch(_){}
  try{ sockets[wp]?.ws?.close?.(); }catch(_){}
  sockets[wp]=null; await fs.promises.rm(sessionPath(wp),{recursive:true,force:true}); starting[wp]=false;
}

function panel(){
  const rows=[[{text:'📊 Statistics',callback_data:'statistics'},{text:'📋 All Information',callback_data:'all_information'}],[{text:'👥 Users',callback_data:'users'},{text:'📦 Application',callback_data:'application'}],[{text:'📢 Broadcast',callback_data:'broadcast'}]];
  for(let i=0;i<WP_SESSIONS.length;i+=2) rows.push(WP_SESSIONS.slice(i,i+2).map(w=>({text:`${connected[w]?'🟢':'🔴'} ${w.toUpperCase()}`,callback_data:`wp_${w}`})));
  rows.push([{text:'📤 Update APK',callback_data:'update_apk'}]); rows.push([{text:'🔄 Refresh',callback_data:'refresh_panel'}]); return rows;
}
function wpControlPanel(wp){ return [[{text:`🔄 Start ${wp.toUpperCase()}`,callback_data:`start_${wp}`}],[{text:`🚪 Logout ${wp.toUpperCase()}`,callback_data:`logout_${wp}`}],[{text:`🗑️ Delete ${wp.toUpperCase()} Session`,callback_data:`delete_${wp}`}],[{text:'⬅️ Back to Admin Panel',callback_data:'back_panel'}]]; }
async function sendPanel(chatId){ await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,{chat_id:chatId,text:'👑 WHATSAPP CONTROL PANEL\n\nWP6 se WP10 tak accounts ko neeche diye buttons se control karein:',reply_markup:{inline_keyboard:panel()}}).catch(e=>console.log('Panel error:',e.message)); }
function stats(){ return `📊 STATISTICS\n\n${WP_SESSIONS.map(w=>`📱 ${w.toUpperCase()}: ${Object.keys(users[w]).length} Users\n📡 ${connected[w]?'🟢 Connected':'🔴 Offline'}`).join('\n\n')}\n\n👥 TOTAL USERS: ${WP_SESSIONS.reduce((n,w)=>n+Object.keys(users[w]).length,0)}\n📦 APK SENT: ${totalApkSent}\n❌ APK FAILED: ${totalApkFailed}`; }
async function wpAction(wp){ if(connected[wp]) return telegram(`🟢 ${wp.toUpperCase()} already connected`); await telegram(`🔄 Starting ${wp.toUpperCase()}...`); startBot(wp); }

async function handleApkDocument(message, chat){
  const doc=message.document;
  if(!awaitingApkUpload){ await telegram('Pehle Admin Panel se 📤 Update APK dabayein.'); return; }
  if(!doc || !/\.apk$/i.test(doc.file_name||'')){ await telegram('Please .apk file document ke roop mein upload karein.'); return; }
  if(doc.file_size && doc.file_size > 20*1024*1024){ await telegram('APK 20 MB se badi hai. Chhoti APK upload karein.'); return; }
  const temp=APK_PATH+'.uploading';
  try{
    const info=await axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/getFile`,{params:{file_id:doc.file_id}});
    const filePath=info.data?.result?.file_path;
    if(!filePath) throw new Error('Telegram file path missing');
    const response=await axios.get(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`,{responseType:'arraybuffer',timeout:120000,maxContentLength:20*1024*1024});
    const buffer=Buffer.from(response.data);
    if(buffer.length<4 || buffer[0]!==0x50 || buffer[1]!==0x4b) throw new Error('Uploaded file is not a valid APK/ZIP container');
    await fs.promises.mkdir(path.dirname(path.resolve(APK_PATH)),{recursive:true});
    await fs.promises.writeFile(temp,buffer);
    if(fs.existsSync(APK_PATH)) await fs.promises.copyFile(APK_PATH,APK_PATH+'.backup');
    await fs.promises.rename(temp,APK_PATH);
    apkBuffer=buffer; awaitingApkUpload=false;
    await telegram(`✅ APK updated successfully.\n📁 Active file: ${path.basename(APK_PATH)}\n💾 Previous APK backup: ${fs.existsSync(APK_PATH+'.backup')?'available':'not needed'}\n\nKisi user ko automatic APK send nahi ki gayi.`);
  }catch(e){
    try{await fs.promises.unlink(temp);}catch(_){}
    await telegram(`❌ APK update failed: ${e.message}\nUpload mode abhi active hai; /cancel se cancel kar sakte hain.`);
  }
}

async function telegramCommands(){
  try{
    const r=await axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates`,{params:{offset:telegramOffset,timeout:30},timeout:35000});
    for(const u of r.data.result||[]){
      telegramOffset=u.update_id+1;
      if(u.callback_query){
        const c=u.callback_query, chat=String(c.message?.chat?.id||''); if(chat!==CHAT_ID) continue;
        await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`,{callback_query_id:c.id}).catch(()=>{});
        const d=c.data;
        if(d==='update_apk'){ awaitingApkUpload=true; await telegram('📤 APK upload mode enabled. Ab APK ko Telegram document ke roop mein bhejein. Cancel ke liye /cancel.'); }
        else if(d==='statistics') await telegram(stats());
        else if(d==='users') await telegram(`👥 USERS\n\n${WP_SESSIONS.map(w=>`📱 ${w.toUpperCase()}: ${Object.keys(users[w]).length}`).join('\n')}\n\n👥 TOTAL: ${WP_SESSIONS.reduce((n,w)=>n+Object.keys(users[w]).length,0)}`);
        else if(d==='application') await telegram(`📦 APPLICATION\n\n📤 Total Sent: ${totalApkSent}\n❌ Total Failed: ${totalApkFailed}`);
        else if(d==='all_information') await telegram(`📋 ALL INFORMATION\n\n${WP_SESSIONS.map(w=>`📱 ${w.toUpperCase()}\n👥 Users: ${Object.keys(users[w]).length}\n📡 Status: ${connected[w]?'🟢 Connected':'🔴 Offline'}`).join('\n\n')}`);
        else if(d==='broadcast') await telegram('📢 BROADCAST\n\nBroadcast feature abhi placeholder hai.');
        else if(d==='refresh_panel') await sendPanel(chat);
        else if(d==='back_panel') await sendPanel(chat);
        else if(d.startsWith('wp_') && valid(d.slice(3))){ const wp=d.slice(3); await telegram(`📱 ${wp.toUpperCase()} CONTROL\n\nStatus: ${connected[wp]?'🟢 Connected':starting[wp]?'🟡 Starting':'🔴 Offline'}\nUsers: ${Object.keys(users[wp]).length}`, wpControlPanel(wp)); }
        else if(d.startsWith('start_') && valid(d.slice(6))) await wpAction(d.slice(6));
        else if(d.startsWith('logout_') && valid(d.slice(7))){ const wp=d.slice(7); try{ await logoutWP(wp); await telegram(`🚪 ${wp.toUpperCase()} logged out and session deleted.\nUse Start to generate a new QR.`); }catch(e){ await telegram(`❌ Logout failed: ${e.message}`); } }
        else if(d.startsWith('delete_') && valid(d.slice(7))){ const wp=d.slice(7); try{ await logoutWP(wp); await telegram(`🗑️ ${wp.toUpperCase()} session deleted.\nUse Start to generate a new QR.`); }catch(e){ await telegram(`❌ Delete failed: ${e.message}`); } }
        continue;
      }
      const chat=String(u.message?.chat?.id||''); if(chat!==CHAT_ID) continue;
      if(u.message?.document){ await handleApkDocument(u.message,chat); continue; }
      const text=u.message?.text?.trim(); if(!text) continue;
      if(text==='/cancel' && awaitingApkUpload){ awaitingApkUpload=false; await telegram('APK upload cancelled.'); }
      else if(text==='/start') await sendPanel(chat);
      else if(text==='/status') await telegram('📊 WhatsApp Status\n\n'+WP_SESSIONS.map(w=>`${w.toUpperCase()} : ${connected[w]?'🟢 Connected':starting[w]?'🟡 Starting':'🔴 Offline'}`).join('\n'));
      else if(text==='/stats') await telegram(stats());
      else if(/^\/wp[1-5]$/i.test(text)) await wpAction(text.slice(1).toLowerCase());
      else if(/^\/logoutwp[1-5]$/i.test(text)){ const wp=text.slice(7).toLowerCase(); try{await logoutWP(wp); await telegram(`✅ ${wp.toUpperCase()} session deleted.\nNext start par new QR milega.`);}catch(e){await telegram(`❌ Logout failed: ${e.message}`);} }
    }
  }catch(e){ console.log('Telegram polling:',e.message); }
  setTimeout(telegramCommands,1000);
}

(async()=>{ await fs.promises.mkdir(SESSION_DIR,{recursive:true}); await saveUsers(); console.log('🤖 WhatsApp 5-WP Manager Ready'); console.log('📁 Sessions:',SESSION_DIR); console.log('📦 APK:',APK_PATH); telegramCommands(); AUTO_START_WPS.forEach((wp,i)=>setTimeout(()=>startBot(wp),2000+i*2000)); })();
