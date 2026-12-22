"""Full-screen display page for the HDMI screen, bound to 127.0.0.1 only (stdlib http.server)."""

from __future__ import annotations

import json
import logging
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("fwg_kiosk.ui")

# Chromium splits a multipart body wherever "--" + boundary occurs, even inside a JPEG, and a part that then
# fails to decode aborts the whole <img> stream (frozen preview). Keep the boundary long, never send a frame
# that contains it, and have the page poll /frame.jpg (one complete JPEG per response) instead.
BOUNDARY = "fwg-kiosk-preview-3f9c1e7a5b2d4c8e"

PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Clock in</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
/* The V1 kiosk's camera view (pi-kiosk/templates/index.html): a large live feed with a coloured box on the
   face, a result card under it (coloured left edge, glyph, big words), a narrow side column, gold accents. */
:root{--bg-0:#0c0c0d;--bg-2:#1d1f23;--ink:#f4f2ef;--muted:#9ea1a8;--gold:#b8860b;--ok:#2fa36b;--bad:#bf4934;
--amber:#e0a343;--line:#2f3238;--panel:linear-gradient(180deg,#ffffff05,#ffffff03)}
*{box-sizing:border-box;margin:0;padding:0;cursor:none}html,body{height:100%;overflow:hidden}
body{height:100vh;display:grid;grid-template-rows:auto minmax(0,1fr) auto;color:var(--ink);
font:16px/1.3 "Segoe UI","Helvetica Neue",sans-serif;background:radial-gradient(1200px 500px at 90% -20%,#b8860b2e,
transparent 60%),radial-gradient(800px 400px at -10% 120%,#b8860b1f,transparent 70%),var(--bg-0)}
header,footer{display:flex;justify-content:space-between;align-items:center;gap:14px;overflow:hidden;background:#0c0c0dd9}
header{min-height:52px;padding:10px 14px;border-bottom:1px solid var(--line)}
/* What this kiosk records fills the top bar, readable from a few steps away without shrinking the camera view.
   Out is blue: red means "not recognized" here. */
header{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr)}.when{grid-column:3;justify-self:end}
#dir{font-size:clamp(1.8rem,8vh,5.5rem);font-weight:800;line-height:1.05;letter-spacing:.06em;white-space:nowrap}
header.in{background:#1f7a4d}header.out{background:#1f5fae}header.auto{background:#6d5520}
header:is(.in,.out,.auto) :is(#dir,b,#kiosk,#date){color:#fff}
.brand{display:flex;align-items:baseline;gap:10px;min-width:0}
.brand b{font-size:1.05rem;letter-spacing:.12rem;color:var(--gold);flex-shrink:0}
#kiosk,#date{color:var(--muted);font-size:.78rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.when{display:flex;align-items:baseline;gap:10px;font-variant-numeric:tabular-nums;flex-shrink:0}
#clock{font-size:1.2rem;font-weight:600;line-height:1}
main{display:grid;grid-template-columns:minmax(0,1fr) clamp(220px,24vw,260px);gap:10px;padding:10px 12px;
min-height:0;overflow:hidden}
.stage,.side{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px;min-height:0;
overflow:hidden}
.stage{display:grid;grid-template-rows:minmax(0,1fr) auto;gap:8px}
.cam{position:relative;border:1px solid #3a3d43;border-radius:10px;overflow:hidden;background:#000;min-height:0}
/* Mirrored, as in V1, so workers see themselves as in a mirror; #face is placed to match. */
#prev{width:100%;height:100%;object-fit:cover;display:block;transform:scaleX(-1)}
#face{position:absolute;border:3px solid var(--gold);pointer-events:none}
body.welcome #face{border-color:#00c800}body.not_recognized #face{border-color:#dc0000}
.card{background:var(--bg-2);border:1px solid var(--line);border-left:6px solid var(--gold);border-radius:10px;
padding:14px 18px;display:flex;align-items:center;gap:16px;overflow:hidden}
#glyph{font-size:clamp(2rem,6vw,4rem);font-weight:700;line-height:1;flex-shrink:0;min-width:1em;text-align:center}
#glyph:empty{display:none}.words{flex:1;min-width:0}
#title{font-size:clamp(1.5rem,4.5vw,3.2rem);font-weight:700;line-height:1.15;overflow-wrap:break-word;
text-wrap:balance}
#detail{color:var(--muted);font-size:clamp(1rem,2.4vw,1.6rem);margin-top:4px;overflow-wrap:break-word}#detail:empty{display:none}
body.welcome .card{border-left-color:var(--ok)}body.welcome #title,body.welcome #glyph{color:var(--ok)}
body.not_recognized .card,body.unavailable .card{border-left-color:var(--bad)}
body.not_recognized #title,body.not_recognized #glyph,body.unavailable #title,body.unavailable #glyph{color:var(--bad)}
.side{display:flex;flex-direction:column;gap:8px}
.side h2{color:var(--gold);font-size:.84rem;letter-spacing:.04rem;text-transform:uppercase}
#recent{list-style:none;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:#0f1114;
min-height:0;flex:1}
#recent li{padding:7px 8px;border-bottom:1px solid #22252a;display:grid;grid-template-columns:auto minmax(0,1fr) auto;
gap:8px;font-size:.78rem;align-items:center}
#recent li>:nth-child(2){overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.pill{font-size:.65rem;border-radius:999px;padding:2px 6px;text-transform:uppercase;letter-spacing:.03rem;white-space:nowrap}
.pill.in{background:#2fa36b33;color:#87dfb3}.pill.out{background:#1f5fae55;color:#a9cdff}
footer{border-top:1px solid var(--line);color:var(--muted);font-size:.74rem;padding:6px 12px}
footer span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#status.ok{color:#87dfb3}#status.warn{color:var(--amber)}#status.bad{color:#ff9e8f}
button,input,select{font:inherit;padding:12px 16px;border-radius:7px;margin:5px;border:1px solid var(--line);
background:#0f1114;color:var(--ink)}
button{border-color:#6d5520;background:#b8860b24;color:#f0d18b;font-weight:600}
button:disabled{opacity:.5}.side>button{width:100%;margin:0;padding:8px 10px;font-size:.8rem}
.pad{position:fixed;inset:0;background:#000000b8;display:none;align-items:center;justify-content:center;font-size:22px}
.pad>div{background:var(--bg-2);border:1px solid #6d5520;border-radius:12px;padding:24px;max-width:760px;width:94vw;
max-height:94vh;overflow:auto;box-shadow:0 20px 60px #0009}
.pad h2{color:var(--gold);font-size:1.1em;margin:8px 0}
.keys{display:grid;grid-template-columns:repeat(3,1fr)}.keys button{font-size:40px;padding:18px}
#pin{font-size:40px;letter-spacing:12px;text-align:center;width:100%;margin:5px 0}
.msg{overflow-wrap:anywhere;min-height:1.4em;color:#ffd27a}.row{display:flex;flex-wrap:wrap;align-items:center}
@media (max-width:1100px),(max-height:640px){header{padding:8px 10px;min-height:46px}.brand b{font-size:.96rem}
#kiosk,#date{font-size:.74rem}#clock{font-size:1.08rem}main{grid-template-columns:minmax(0,1fr) 228px;gap:8px;padding:8px 10px}
.stage,.side{padding:8px;border-radius:10px}.card{gap:10px;padding:8px 10px}footer{font-size:.7rem;padding:5px 10px}}
</style></head><body class="ready">
<header id="head"><div class="brand"><b>FW GATEKEEPER</b><span id="kiosk"></span></div><div id="dir" hidden></div>
<div class="when"><span id="clock">--:--:--</span><span id="date"></span></div></header>
<main><section class="stage"><div class="cam"><img id="prev" alt=""><div id="face" hidden></div></div>
<div class="card"><div id="glyph" aria-hidden="true"></div><div class="words"><h1 id="title">Starting…</h1><div id="detail"></div></div></div>
</section><aside class="side"><button onclick="openPad()">Supervisor</button><h2>Today log</h2><ul id="recent"></ul></aside></main>
<footer><span id="status"></span></footer>
<div class="pad" id="pad"><div><h2>Supervisor PIN</h2><input id="pin" type="password" inputmode="numeric" readonly>
<div class="keys" id="keys"></div><div class="msg" id="pinmsg"></div><div class="row" id="who"></div>
<button onclick="sendPin()">Enter</button><button onclick="closePad()">Cancel</button></div></div>
<div class="pad" id="sup"><div><h2 id="supname"></h2>
<h2>Record a punch</h2><div class="msg" id="manualoff"></div><div class="row"><select id="w"></select>
<button onclick="manual('in')">Clock in</button><button onclick="manual('out')">Clock out</button></div>
<h2>Enroll a face</h2><div class="row"><select id="ew"></select><input id="nn" placeholder="or new name">
<input id="nd" placeholder="department (optional)"><input id="ne" placeholder="employee ID (optional)"></div>
<label class="row"><input type="checkbox" id="consent">
The worker agrees to have a face template saved for clocking in.</label>
<button id="capture" onclick="enroll()">Look at the camera and start</button>
<button id="recover" onclick="enroll(true)">Check previous enrollment</button>
<div class="msg" id="reference"></div>
<button hidden id="ack" onclick="enroll(true,pendingRef)">Reference recorded</button>
<div class="msg" id="supmsg"></div><div id="adm"></div><button onclick="leave()">Done</button></div></div>
<script>
let tok=null,choice=null,padTimer=0;const $=id=>document.getElementById(id);
const keys=$('keys');[1,2,3,4,5,6,7,8,9,'⌫',0,'C'].forEach(k=>{const b=document.createElement('button');
b.textContent=k;b.onclick=()=>{idlePad(60);const p=$('pin');p.value=k==='C'?'':k==='⌫'?p.value.slice(0,-1):(p.value+k).slice(0,8)};keys.append(b)});
// The factory's time zone (from the server's settings), as punch times use; the browser's until it is known.
let tz;function when(o){const n=new Date();try{return n.toLocaleString('en-US',{...o,timeZone:tz})}catch{return n.toLocaleString('en-US',o)}}
function tick(){$('clock').textContent=when({hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:true});
$('date').textContent=when({weekday:'short',month:'short',day:'numeric'})}
setInterval(tick,1000);tick();
// The face box: f is [x1,y1,x2,y2] as fractions of the camera frame; drawn over the mirrored, cropped feed.
let face=null;function placeFace(){const b=$('face'),img=$('prev'),W=b.parentElement.clientWidth,H=b.parentElement.clientHeight;
 if(!face){b.hidden=true;return}
 const nw=img.naturalWidth||4,nh=img.naturalHeight||3,k=Math.max(W/nw,H/nh),w=nw*k,h=nh*k,[x1,y1,x2,y2]=face;
 Object.assign(b.style,{left:(W-w)/2+(1-x2)*w+'px',top:(H-h)/2+y1*h+'px',width:(x2-x1)*w+'px',height:(y2-y1)*h+'px'});b.hidden=false}
addEventListener('resize',placeFace);
const DIRECTION={in:'CLOCK IN',out:'CLOCK OUT',auto:'CLOCK IN / OUT'};
const GLYPH={welcome:'✓',not_recognized:'✗',unavailable:'✗'},esc=t=>String(t).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json',
'X-Session':tok||''},body:JSON.stringify(b||{})});return r.json()}
function resetSup(){invalidateConsent();showReference(null);for(const id of ['w','ew','nn','nd','ne'])$(id).value=''}
function idlePad(s){clearTimeout(padTimer);padTimer=setTimeout(closePad,s*1000)}
function openPad(){$('pin').value='';choice=null;$('who').replaceChildren();$('pinmsg').textContent='';$('pad').style.display='flex';idlePad(60)}
function closePad(){clearTimeout(padTimer);$('pin').value='';choice=null;$('who').replaceChildren();$('pad').style.display='none'}
async function sendPin(memberId){const body=memberId?{choice,memberId}:{pin:$('pin').value};$('pin').value='';choice=null;$('who').replaceChildren();
const r=await post('/pin',body);
if(r.choose){choice=r.choice;idlePad(r.choiceSeconds||30);$('pinmsg').textContent=r.message;for(const c of r.choose){const b=document.createElement('button');
b.textContent=c.name;b.onclick=()=>sendPin(c.id);$('who').append(b)}return}
if(!r.ok){$('pinmsg').textContent=r.message;return}tok=r.token;closePad();$('supname').textContent='Supervisor: '+r.name;
const ws=(await post('/workers')).workers||[];for(const s of [$('w'),$('ew')]){s.replaceChildren(new Option('Choose a worker',''),
...ws.map(w=>{
 const option=new Option(`${w.name} · ${w.department||'Unknown department'} · ${w.employee_id?'ID '+w.employee_id+' · ':''}Worker ${w.worker_id}${w.active?'':' (inactive)'}`,w.worker_id);
 option.dataset.sequence=String(w.sequence);
 if(s.id==='ew')option.disabled=!w.active||!Number.isSafeInteger(w.sequence)||w.sequence<1;
 return option;
}))}
resetSup();$('supmsg').textContent='';$('sup').style.display='flex'}
async function manual(t){if(!$('w').value){$('supmsg').textContent='Choose a worker first.';return}
const r=await post('/manual',{workerId:$('w').value,type:t});$('supmsg').textContent=r.message}
const enrollmentFields=['ew','nn','nd','ne'];
let witnessed=null, busy=false, pendingRef=null;
function invalidateConsent(){$('consent').checked=false;witnessed=null}
for(const id of enrollmentFields)$(id).oninput=$(id).onchange=invalidateConsent;
function target(){
 const selected=$('ew').value, [name,department,employeeId]=['nn','nd','ne'].map(id=>$(id).value.trim());
 if(selected){
  const sequence=Number($('ew').selectedOptions[0].dataset.sequence);
  if(name||department||employeeId||!Number.isSafeInteger(sequence)||sequence<1)return null;
  return {id:selected,sequence};
 }
 return name?{new:{name,department,employeeId:employeeId||null}}:null;
}
$('consent').onchange=()=>{
 const worker=target();
 if(!$('consent').checked||!worker){
  if(!worker)$('supmsg').textContent='Choose one current worker or enter a new name before confirming consent.';
  invalidateConsent();return;
 }
 witnessed={worker,at:performance.now()};
};
function showReference(ref){
 pendingRef=ref;$('ack').hidden=!ref;
 $('reference').textContent=ref?'Enrollment reference '+ref:'';
}
async function enroll(recover=false,ack=null){
 if(busy)return;
 if(!recover&&(!witnessed||!$('consent').checked||JSON.stringify(witnessed.worker)!==JSON.stringify(target()))){
  invalidateConsent();$('supmsg').textContent='Review the worker and confirm consent first.';return;
 }
 const session=tok;
 const payload=recover?{ack}:{worker:witnessed.worker,consentAgeMs:Math.round(performance.now()-witnessed.at)};
 busy=true;invalidateConsent();
 const controls=[...enrollmentFields,'consent','capture','recover','ack'].map($);
 controls.forEach(e=>e.disabled=true);
 $('supmsg').textContent=recover?'Checking previous enrollment…':'Hold still and look at the camera…';
 try{
  const r=await post(recover?'/enroll/recover':'/enroll/capture',payload);
  if(tok!==session)return;
  $('supmsg').textContent=r.message;
  if(r.ok){resetSup();showReference(r.pendingId||null)}
 }catch{
  if(tok===session)$('supmsg').textContent='Check the previous enrollment before retrying.';
 }finally{
  busy=false;controls.forEach(e=>e.disabled=false);
 }
}
async function leave(){await post('/exit');tok=null;resetSup();$('sup').style.display='none'}
async function preview(){const i=$('prev'),ac=new AbortController(),t=setTimeout(()=>ac.abort(),5000);
try{const r=await fetch('/frame.jpg',{cache:'no-store',signal:ac.signal});if(r.ok){const u=URL.createObjectURL(await r.blob()),o=i.src;
await Promise.race([new Promise(ok=>{i.onload=i.onerror=ok;i.src=u}),new Promise(ok=>setTimeout(ok,5000))]);
if(o.startsWith('blob:'))URL.revokeObjectURL(o)}}catch{}finally{clearTimeout(t);setTimeout(preview,200)}}
preview();
new EventSource('/events').onmessage=ev=>{const d=JSON.parse(ev.data);document.body.className=d.kind;
$('title').textContent=d.title;$('detail').textContent=d.detail;$('kiosk').textContent=d.kiosk;$('status').textContent=d.status;
$('dir').textContent=DIRECTION[d.direction]||'';$('head').className=d.direction||'';$('dir').hidden=!DIRECTION[d.direction];
$('glyph').textContent=GLYPH[d.kind]||'';face=d.face||null;placeFace();
if((d.timezone||undefined)!==tz){tz=d.timezone||undefined;tick()}
$('status').className=d.status==='Online'?'ok':d.status.startsWith('Offline')?'warn':'bad';
$('recent').innerHTML=d.recent.map(p=>`<li><span class="pill ${p.type==='in'?'in':'out'}">${p.type==='in'?'clock in':'clock out'}</span><span>${esc(p.name)}</span><span>${esc(p.time)}</span></li>`).join('');
$('adm').textContent=`Waiting to upload: ${d.queued}${d.waiting?` (${d.waiting})`:''}. Refused by server: ${d.quarantined}${d.rejected?` (${d.rejected})`:''}.`+(d.clockStatus==='skewed'?' Clock is off; check the network time.':'');
$('manualoff').textContent=d.manualOff?'Manual punches are off: the server has not given this kiosk a PIN sealing key. Tell an admin.':'';
if(d.kind!=='supervisor'&&tok){tok=null;resetSup();$('sup').style.display='none'}};
</script></body></html>"""


def _jpeg(frame) -> bytes | None:
    """The preview image: 320x240 JPEG, in memory only."""
    import cv2
    ok, jpg = cv2.imencode(".jpg", cv2.resize(frame.bgr, (320, 240)))
    return jpg.tobytes() if ok else None


def serve(kiosk, port: int, host: str = "127.0.0.1") -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def parse_request(self):
            if not super().parse_request():
                return False
            # Loopback binding is not an origin boundary: never serve a browser
            # request addressed to an attacker-controlled hostname. Match literal
            # authorities, including the actual bound port (also supports port=0).
            port = self.server.server_port
            authorities = {f"{name}:{port}" for name in ("localhost", "127.0.0.1", "[::1]")}
            if port == 80:
                authorities.update(("localhost", "127.0.0.1", "[::1]"))
            hosts = self.headers.get_all("Host", [])
            origins = self.headers.get_all("Origin", [])
            host = hosts[0].lower() if len(hosts) == 1 else ""
            trusted = host in authorities and len(origins) <= 1
            if origins:
                trusted = trusted and origins[0].lower() == "http://" + host
            # Cross-site navigations and reads can omit Origin; keep CLI/health
            # requests without browser metadata working.
            trusted = trusted and self.headers.get("Sec-Fetch-Site", "").lower() != "cross-site"
            if not trusted:
                self.close_connection = True
                self._json({"error": "Untrusted local UI origin."}, 403)
                return False
            return True

        def log_message(self, fmt, *args):
            log.debug(fmt, *args)

        def _send(self, status: int, body: bytes, ctype: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, status: int = 200) -> None:
            self._send(status, json.dumps(obj).encode(), "application/json")

        def do_GET(self):
            if self.path == "/":
                return self._send(200, PAGE.encode(), "text/html; charset=utf-8")
            if self.path == "/healthz":
                h = kiosk.healthz()
                return self._json(h, 200 if h["ok"] else 503)
            if self.path == "/events":
                return self._events()
            if self.path == "/frame.jpg":
                frame = kiosk.latest
                jpg = _jpeg(frame) if frame is not None else None
                if not jpg:
                    return self._json({"error": "No camera frame."}, 503)
                return self._send(200, jpg, "image/jpeg")
            if self.path == "/stream.mjpg":
                return self._stream()
            self._json({"error": "not found"}, 404)

        def do_POST(self):
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            except ValueError:
                return self._json({"ok": False, "message": "Bad request."}, 400)
            if self.path == "/pin":
                member = body.get("memberId")
                member = member if isinstance(member, str) else None
                if "choice" in body:  # "Tap your name": the kiosk holds the PIN, the page only a one-use token
                    return self._json(kiosk.choose(body.get("choice"), member))
                return self._json(kiosk.pin(str(body.get("pin", "")), member))
            sup = kiosk.supervisor(self.headers.get("X-Session"))
            if not sup:
                return self._json({"ok": False, "message": "Enter your PIN again."}, 403)
            if self.path == "/exit":
                kiosk.exit_supervisor()
                return self._json({"ok": True})
            if self.path == "/workers":
                return self._json({"workers": kiosk.store.workers()})
            if self.path == "/manual":
                return self._json(kiosk.manual_punch(sup, str(body.get("workerId", "")), body.get("type")))
            if self.path in ("/enroll/capture", "/enroll/recover"):
                if not isinstance(body, dict):
                    return self._json({"ok": False, "message": "Bad request."}, 400)
                return self._json(kiosk.enrollment(sup, body, recover=self.path == "/enroll/recover"))
            self._json({"error": "not found"}, 404)

        def _events(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            last, last_sent = None, 0.0
            try:
                while not kiosk.stopping.is_set():
                    data = json.dumps(kiosk.display())
                    if data != last or time.monotonic() - last_sent > 15:
                        self.wfile.write(f"data: {data}\n\n".encode())
                        self.wfile.flush()
                        last, last_sent = data, time.monotonic()
                    time.sleep(0.25)
            except (BrokenPipeError, ConnectionResetError):
                pass
            self.close_connection = True

        def _stream(self):  # diagnostics (curl); the page polls /frame.jpg
            marker = b"--" + BOUNDARY.encode()
            self.send_response(200)
            self.send_header("Content-Type", f"multipart/x-mixed-replace; boundary={BOUNDARY}")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                while not kiosk.stopping.is_set():
                    frame = kiosk.latest
                    jpg = _jpeg(frame) if frame is not None else None
                    if jpg and marker not in jpg:
                        self.wfile.write(marker + b"\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n"
                                         % len(jpg) + jpg + b"\r\n")
                        self.wfile.flush()
                    time.sleep(0.2)
            except (BrokenPipeError, ConnectionResetError):
                pass
            self.close_connection = True

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, name="fwg-ui", daemon=True).start()
    return server
