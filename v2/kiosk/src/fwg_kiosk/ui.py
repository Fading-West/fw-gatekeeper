"""Full-screen display page for the HDMI screen, bound to 127.0.0.1 only (stdlib http.server)."""

from __future__ import annotations

import json
import logging
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("fwg_kiosk.ui")

PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Clock in</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}body{margin:0;font:24px/1.3 system-ui,sans-serif;background:#0b1d33;color:#fff;
height:100vh;display:flex;flex-direction:column;transition:background .2s}
body.welcome{background:#0d5e2b}body.not_recognized{background:#8a1c1c}body.unavailable{background:#7a4b00}
body.supervisor{background:#2b2f36}
header,footer{display:flex;justify-content:space-between;align-items:center;padding:16px 28px;font-size:26px}
#clock{font-size:44px;font-weight:700}main{flex:1;display:flex;flex-direction:column;align-items:center;
justify-content:center;text-align:center;padding:0 24px}#title{font-size:68px;font-weight:800;margin:0}
#detail{font-size:34px;opacity:.9;margin-top:16px}#prev{width:320px;border-radius:8px;margin-top:24px;opacity:.85}
#recent{list-style:none;margin:0;padding:0;font-size:22px;opacity:.85}button,input,select{font:inherit;
padding:14px 20px;border-radius:10px;border:0;margin:6px}button{background:#fff;color:#111;font-weight:700}
.pad{position:fixed;inset:0;background:#000d;display:none;align-items:center;justify-content:center}
.pad>div{background:#1d232b;padding:28px;border-radius:16px;max-width:760px;width:94vw;max-height:94vh;overflow:auto}
.keys{display:grid;grid-template-columns:repeat(3,1fr)}.keys button{font-size:40px;padding:18px}
#pin{font-size:40px;letter-spacing:12px;text-align:center;width:100%}.msg{min-height:1.4em;color:#ffd27a}
h2{margin:8px 0}.row{display:flex;flex-wrap:wrap;align-items:center}
</style></head><body class="ready">
<header><span id="kiosk"></span><span id="clock"></span></header>
<main><h1 id="title">Starting…</h1><div id="detail"></div><img id="prev" src="/stream.mjpg" alt=""></main>
<footer><span id="status"></span><ul id="recent"></ul><button onclick="openPad()">Supervisor</button></footer>
<div class="pad" id="pad"><div><h2>Supervisor PIN</h2><input id="pin" type="password" inputmode="numeric" readonly>
<div class="keys" id="keys"></div><div class="msg" id="pinmsg"></div><div class="row" id="who"></div>
<button onclick="sendPin()">Enter</button><button onclick="closePad()">Cancel</button></div></div>
<div class="pad" id="sup"><div><h2 id="supname"></h2>
<h2>Record a punch</h2><div class="msg" id="manualoff"></div><div class="row"><select id="w"></select>
<button onclick="manual('in')">Clock in</button><button onclick="manual('out')">Clock out</button></div>
<h2>Enroll a face</h2><div class="row"><select id="ew"></select><input id="nn" placeholder="or new name">
<input id="nd" placeholder="department"><input id="ne" placeholder="employee ID (optional)"></div>
<label class="row"><input type="checkbox" id="consent" onchange="consentAt=performance.now()">
The worker agrees to have a face template saved for clocking in.</label>
<button onclick="enroll()">Look at the camera and start</button>
<div class="msg" id="supmsg"></div><div id="adm"></div><button onclick="leave()">Done</button></div></div>
<script>
let tok=null,consentAt=0,choice=null,padTimer=0;const $=id=>document.getElementById(id);
const keys=$('keys');[1,2,3,4,5,6,7,8,9,'⌫',0,'C'].forEach(k=>{const b=document.createElement('button');
b.textContent=k;b.onclick=()=>{idlePad(60);const p=$('pin');p.value=k==='C'?'':k==='⌫'?p.value.slice(0,-1):(p.value+k).slice(0,8)};keys.append(b)});
function tick(){$('clock').textContent=new Date().toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}
setInterval(tick,1000);tick();
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json',
'X-Session':tok||''},body:JSON.stringify(b||{})});return r.json()}
function resetSup(){$('consent').checked=false;consentAt=0;for(const id of ['w','ew','nn','nd','ne'])$(id).value=''}
function idlePad(s){clearTimeout(padTimer);padTimer=setTimeout(closePad,s*1000)}
function openPad(){$('pin').value='';choice=null;$('who').replaceChildren();$('pinmsg').textContent='';$('pad').style.display='flex';idlePad(60)}
function closePad(){clearTimeout(padTimer);$('pin').value='';choice=null;$('who').replaceChildren();$('pad').style.display='none'}
async function sendPin(memberId){const body=memberId?{choice,memberId}:{pin:$('pin').value};$('pin').value='';choice=null;$('who').replaceChildren();
const r=await post('/pin',body);
if(r.choose){choice=r.choice;idlePad(r.choiceSeconds||30);$('pinmsg').textContent=r.message;for(const c of r.choose){const b=document.createElement('button');
b.textContent=c.name;b.onclick=()=>sendPin(c.id);$('who').append(b)}return}
if(!r.ok){$('pinmsg').textContent=r.message;return}tok=r.token;closePad();$('supname').textContent='Supervisor: '+r.name;
const ws=(await post('/workers')).workers||[];for(const s of [$('w'),$('ew')]){s.innerHTML='<option value="">Choose a worker</option>'+
ws.map(w=>`<option value="${w.worker_id}">${w.name.replace(/</g,'&lt;')}${w.active?'':' (inactive)'}</option>`).join('')}
resetSup();$('supmsg').textContent='';$('sup').style.display='flex'}
async function manual(t){if(!$('w').value){$('supmsg').textContent='Choose a worker first.';return}
const r=await post('/manual',{workerId:$('w').value,type:t});$('supmsg').textContent=r.message}
async function enroll(){if(!$('consent').checked){$('supmsg').textContent='Tick the consent box first.';return}
const w=$('ew').value?{id:$('ew').value}:{new:{name:$('nn').value.trim(),department:$('nd').value.trim(),employeeId:$('ne').value.trim()||null}};
if(!w.id&&(!w.new.name||!w.new.department)){$('supmsg').textContent='Choose a worker or type a name and department.';return}
$('supmsg').textContent='Hold still and look at the camera…';
const r=await post('/enroll/submit',{worker:w,consentAgeMs:Math.round(performance.now()-consentAt)});$('supmsg').textContent=r.message;
if(r.ok)resetSup()}
async function leave(){await post('/exit');tok=null;resetSup();$('sup').style.display='none'}
new EventSource('/events').onmessage=ev=>{const d=JSON.parse(ev.data);document.body.className=d.kind;
$('title').textContent=d.title;$('detail').textContent=d.detail;$('kiosk').textContent=d.kiosk;$('status').textContent=d.status;
$('recent').innerHTML=d.recent.map(p=>`<li>${p.time} ${p.type==='in'?'in':'out'} · ${p.name.replace(/</g,'&lt;')}</li>`).join('');
$('adm').textContent=`Waiting to upload: ${d.queued}${d.waiting?` (${d.waiting})`:''}. Refused by server: ${d.quarantined}${d.rejected?` (${d.rejected})`:''}.`+(d.clockStatus==='skewed'?' Clock is off; check the network time.':'');
$('manualoff').textContent=d.manualOff?'Manual punches are off: the server has not given this kiosk a PIN sealing key. Tell an admin.':'';
if(d.kind!=='supervisor'&&tok){tok=null;resetSup();$('sup').style.display='none'}};
</script></body></html>"""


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
            if self.path == "/enroll/submit":
                return self._json(kiosk.enroll(sup, body.get("worker") or {}, int(body.get("consentAgeMs") or 0)))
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

        def _stream(self):
            import cv2
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=f")
            self.end_headers()
            try:
                while not kiosk.stopping.is_set():
                    frame = kiosk.latest
                    if frame is not None:
                        ok, jpg = cv2.imencode(".jpg", cv2.resize(frame.bgr, (320, 240)))
                        if ok:
                            self.wfile.write(b"--f\r\nContent-Type: image/jpeg\r\n\r\n" + jpg.tobytes() + b"\r\n")
                            self.wfile.flush()
                    time.sleep(0.2)
            except (BrokenPipeError, ConnectionResetError):
                pass
            self.close_connection = True

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, name="fwg-ui", daemon=True).start()
    return server
