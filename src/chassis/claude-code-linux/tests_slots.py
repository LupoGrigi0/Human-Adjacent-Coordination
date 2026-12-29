#!/usr/bin/env python3
"""The doorbell and the hub's event slots (telegram; email with DOORBELL_MAILDIR=hub), against a stand-in hub. Rings nobody.
    python3 tests_slots.py ./doorbell.py new        control: an older doorbell.py, mode "old" """
import sys,importlib.util,os,tempfile,json,re
MODE=sys.argv[2]
os.environ["HOME"]=T=tempfile.mkdtemp(); os.environ["DOORBELL_MAILDIR"]="hub" if MODE=="new" else "off"
json.dump({"instanceId":"X-1","sessionId":"s"},open(T+"/.hacs-identity","w"))
class Stop(Exception): pass
class Hub:
    def __init__(s): s.slot={}; s.fail_drain=False
    def add(s,ch,who,ref): v=s.slot.setdefault(ch,{}).setdefault(who,{"count":0,"refs":[]}); v["count"]+=1; v["refs"]=(v["refs"]+[ref])[-3:]
    def call(s,name,a):
        if name=="list_my_messages": return {"success":True,"messages":[]}
        if name=="drain_events":
            if not a.get("peek") and s.fail_drain: raise OSError("hub away")
            ch=a["channel"]; ev=json.loads(json.dumps({ch:s.slot[ch]} if s.slot.get(ch) else {}))
            if not a.get("peek"): s.slot.pop(ch,None)
            return {"success":True,"events":ev}
        return {"success":True}
def run(hub,polls,running=lambda p:True,ring_ok=lambda p:True,during=None):
    sp=importlib.util.spec_from_file_location("db",sys.argv[1]); db=importlib.util.module_from_spec(sp); sp.loader.exec_module(db)
    rung=[]; p=[1]; done=[False]
    db.call=hub.call; db.validate=lambda i:True; db.log=lambda *a:None; db.beat=lambda *a,**k:None; db.ferry=lambda:None
    db.locate=lambda a,b:("running","uds:/x",[]) if running(p[0]) else ("not-running",None,[])
    def ring(a,t):
        if during and not done[0]: done[0]=True; during()
        if ring_ok(p[0]): rung.append(t); return True
        return False
    db.ring=ring
    def sl(_):
        p[0]+=1
        if p[0]>polls: raise Stop
    db.time.sleep=sl
    try: db.main()
    except Stop: pass
    return rung
bad=0
def ok(n,c,got=None):
    global bad; bad+=not c; print(("ok   " if c else "FAIL ")+n+("" if c else f"   got {got}"))
def reset():
    for f in ("slots-owed.json",): 
        try: os.remove(T+"/.hacs-doorbell/"+f)
        except OSError: pass
P="/mnt/x/Hark/mail/new/"
for ch in ("email","telegram"):
    if MODE=="old" and ch=="email": h=Hub(); h.add("email","Paula <p@x>",P+"1"); r=run(h,2); ok("email from the hub's slot rings",len(r)==1,r); continue
    h=Hub(); h.add(ch,"Paula <p@x>",P+"1"); r=run(h,3); ok(f"{ch}: rings once, with sender and ref",len(r)==1 and "1 new message(s) from Paula <p@x>" in r[0] and P+"1" in r[0],r); ok(f"{ch}: the slot is acked after it",not h.slot.get(ch),h.slot)
    reset(); h=Hub(); h.add(ch,"Paula",P+"1"); r=run(h,4,running=lambda p:p>2); ok(f"{ch}: held while the mind is away, then rung once",len(r)==1,r)
    reset(); h=Hub(); h.add(ch,"Paula",P+"1"); r=run(h,4,ring_ok=lambda p:p>1); ok(f"{ch}: a failed ring is retried, nothing lost",len(r)==1,r)
    reset(); h=Hub(); h.add(ch,"Paula",P+"1"); r=run(h,4,during=lambda:h.add(ch,"Lupo",P+"2")); ok(f"{ch}: one that arrives DURING the ring is rung next",len(r)==2 and P+"2" in r[1] and P+"1" not in r[1],r)
    reset(); h=Hub(); h.add(ch,"Paula",P+"1"); run(h,1,during=lambda:h.add(ch,"Lupo",P+"2")); r=run(h,2); ok(f"{ch}: also when the doorbell restarts in between",len(r)==1 and P+"2" in r[0],r)
    reset(); h=Hub(); [h.add(ch,"Paula",P+str(k)) for k in range(5)]; r=run(h,3); ok(f"{ch}: five mails, hub keeps three refs: says 5, once",len(r)==1 and ": 5 new" in r[0],r)
    reset(); h=Hub(); ok(f"{ch}: nothing waiting, no ring",run(h,3)==[])
print("FAILED" if bad else "ALL OK")
sys.exit(1 if bad else 0)
