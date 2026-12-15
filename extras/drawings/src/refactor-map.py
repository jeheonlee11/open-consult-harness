"""Round 5 harness: overall picture, clean version.
Self-contained. Run: python3 clean.py out.svg ; node shot.js out.svg 2"""
import html, re, sys

KIND = {  # fill, stroke, ink  (same legend colours as round5-overall)
    "model": ("#fdebd0", "#c98f3c", "#3a2a10"),
    "code":  ("#e3f4ec", "#5aa583", "#12301f"),
    "fail":  ("#a8443a", "#7c2f27", "#ffffff"),
    "ext":   ("#eeece4", "#9a9584", "#2a2820"),
    "store": ("#dce9fb", "#5d86c4", "#122544"),
    "exit":  ("#ffffff", "#2f7d4f", "#12301f"),
}
W, H = 2840, 1440
NEWC = "#b4530a"
BADGE = {}
PAD, LH = 18, 22
boxes, back, arrows, els, labels = {}, [], [], [], []
RED = "#a8443a"

def esc(t): return html.escape(t, quote=False)

def rich(t):  # `code` -> monospace span ; trailing ^ -> NEW tag
    new = t.endswith("^"); t = t[:-1].rstrip() if new else t
    return _rich(t) + (f'<tspan class="new" dx="7" fill="{NEWC}">NEW</tspan>' if new else "")
def _rich(t):
    return "".join(f'<tspan class="mono">{esc(p)}</tspan>' if i % 2 else esc(p) for i, p in enumerate(t.split("`")))

def zone(x, y, w, h, label, fill, stroke):
    back.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="{fill}" stroke="{stroke}" stroke-width="1"/>'
                f'<text x="{x+18}" y="{y+25}" class="zl">{esc(label.upper())}</text>')

def box(id, x, y, w, kind, title, lines, path=""):
    fill, stroke, ink = KIND[kind]
    h = PAD + 16 + (19 if path else 0) + 6 + len(lines) * LH + PAD - 6
    g = [f'<g data-box="{id}"><rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="{fill}" stroke="{stroke}" stroke-width="1.4"/>',
         f'<text x="{x+PAD}" y="{y+PAD+13}" class="bt" fill="{ink}">{rich(title)}</text>']
    yy = y + PAD + 13
    if path:
        yy += 19
        g.append(f'<text x="{x+PAD}" y="{yy}" class="bs" fill="{ink}" opacity=".55">{esc(path)}</text>')
    yy += 6
    for ln in lines:
        yy += LH
        g.append(f'<text x="{x+PAD}" y="{yy}" class="bl" fill="{ink}">{rich(ln)}</text>')
    g.append("</g>")
    if id in BADGE: g.append(badge(x + w - 4, y + 4, BADGE[id]))
    els.append("".join(g)); boxes[id] = (x, y, w, h)
    return y + h

def badge(cx, cy, n):
    return f'<circle cx="{cx}" cy="{cy}" r="14" fill="#1f2937" stroke="#fff" stroke-width="2"/><text x="{cx}" y="{cy+5}" text-anchor="middle" class="bn">{n}</text>'

def pt(id, side, o=0.5):
    x, y, w, h = boxes[id]
    return {"r": (x + w, y + h * o), "l": (x, y + h * o), "t": (x + w * o, y), "b": (x + w * o, y + h)}[side]

def line(pts, label="", seg=0, lp=0.5, color="#444", dash=False, dy=0):
    d = "M" + " L".join(f"{x:.0f},{y:.0f}" for x, y in pts)
    mk = "ar" if color == "#444" else "arr"
    da = ' stroke-dasharray="6 5"' if dash else ''
    arrows.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="1.7"{da} marker-end="url(#{mk})"/>')
    if label:
        (ax, ay), (bx, by) = pts[seg], pts[seg + 1]
        lx, ly = ax + (bx - ax) * lp, ay + (by - ay) * lp + dy
        wl = len(label.replace("`","")) * 6.9 + 12
        labels.append(f'<g class="lab"><rect x="{lx - wl/2:.0f}" y="{ly - 11:.0f}" width="{wl:.0f}" height="21" rx="4" fill="#fff" opacity=".96"/>'
                      f'<text x="{lx:.0f}" y="{ly + 4:.0f}" class="al" text-anchor="middle" fill="{color}">{rich(label)}</text></g>')

# ---------- zones ----------
ZT, ZB = 130, 1090
zone(365, ZT, 400, ZB - ZT, "1 · Intake & safety", "#f5f8fc", "#d5e0ee")
zone(795, ZT, 950, ZB - ZT, "2 · Agent loop & tools", "#fbf8f2", "#eadfc9")
zone(1775, ZT, 1025, ZB - ZT, "3 · Review & exits", "#f4f9f6", "#cfe3d8")
# footer band under the agent loop
back.append(f'<rect x="795" y="1110" width="950" height="167" rx="10" fill="#f5f4f0" stroke="#dedbd0" stroke-width="1"/>')

# ---------- boxes ----------
ROW = 450
box("caller", 12, ROW + 14, 246, "ext", "Caller",
    ["Patient runner or web tester", "Sends all messages + last state"])

box("screen", 390, 175, 350, "model", "Safety screen",
    ["Separate model call, every patient message",
     "Starts with the agent's first step",
     "Not a tool: the agent cannot skip it"], "src/agent/screen.ts")
box("api", 390, ROW, 350, "code", "POST /v1/converse",
    ["Checks the state's signature (HMAC)",
     "State must match this conversation ^",
     "Edited, broken or mismatched: dropped",
     "Re-finds records by the same exact rule"], "src/api/converse.ts")
box("state", 390, 740, 350, "store", "Chart = the only state",
    ["Signed, carried by the caller",
     "Typed fields + the patient's own words",
     "Never holds records"], "src/agent/state.ts")

box("agent", 820, ROW, 360, "model", "Agent loop",
    ["The model runs the consult",
     "Each step: short thought + tool calls",
     "Ends on `reply` or `submit_decision`",
     "At most 6 steps per message",
     "Stops on repeat calls or refusals"], "src/agent/agent.ts · runTurn")
box("tools", 1320, ROW, 380, "code", "Five tools, each checked by code",
    ["`update_chart`: typed values + real quotes,",
     "   model check: quote supports the value ^",
     "`search_records`: consent + exact match",
     "`load_protocol`: one protocol file",
     "`reply`: reply check + label-claim check",
     "`submit_decision`: code gates, then reviewer"], "src/agent/agent.ts")
box("skills", 1320, 712, 310, "store", "23 protocol files",
    ["One per product: must-know items,",
     "how it's decided, red flags, doses",
     "Built from the reviewer's tables",
     "A test fails if a file is stale"], "skills/*.md · src/agent/skills.ts")
box("records", 1320, 908, 380, "ext", "Records server",
    ["Hospital and clinic records",
     "Legal name + birth date + phone or ZIP",
     "Several matches: nothing is read"], "src/intake/records-client.ts")

box("pre", 1890, ROW, 380, "code", "Gates before review",
    ["Open warning-sign question: ask it first",
     "Prescribe needs Utah, 18+, consent,",
     "typed pregnancy / breastfeeding / allergies,",
     "nothing still needed, every message screened"], "src/agent/agent.ts · submitTool")
box("reviewer", 1890, 660, 380, "model", "Independent reviewer",
    ["Runs on a second provider (OpenAI) ^",
     "Sees chart, protocol criteria, code pre-checks",
     "Never sees the agent's proposal",
     "Grades each item: met / unmet / missing"], "src/agent/review.ts · src/stageb/decide.ts")
box("post", 1890, 855, 380, "code", "Gates after review",
    ["Agent and reviewer must agree (1 retry)",
     "Prescription: rules engine on records +",
     "typed chart values ^",
     "(12 of 23 products), then label-claim check",
     "Final message is written by code"], "src/agent/review.ts · src/rules.ts")

XB, WB = 2470, 305
box("urgent", XB, 165, WB, "fail", "urgent_care",
    ["Forced by screen, agent or reviewer", "Overrides everything else"])
box("out_ask", XB, 300, WB, "exit", "Reply + new signed state",
    ["`status: ask` · the consult continues"])
box("out_dec", XB, 560, WB, "exit", "Decision + chart",
    ["prescribe, decline, needs_more,", "urgent_care or defer_to_physician", "`status: decided` · the consult ends"])
box("handoff", XB, 0, WB, "fail", "Physician hand-off",
    ["Any failure that cannot be recovered:", "no reviewer answer, 2nd disagreement,",
     "rules engine blocks or breaks,", "records lost, any exception"])
# centre the hand-off on the lower exit of "Gates after review"
_, hy = pt("post", "r", 0.78); x, y, w, h = boxes["handoff"]
els[-1] = els[-1]  # re-draw at the right height
els.pop(); del boxes["handoff"]
box("handoff", XB, round(hy - h / 2), WB, "fail", "Physician hand-off",
    ["Any failure that cannot be recovered:", "no reviewer answer, 2nd disagreement,",
     "rules engine blocks or breaks,", "records lost, any exception"])

box("llm", 820, 1124, 360, "code", "Model client",
    ["Timeouts, one retry, spend cap", "Token counts per call type"], "src/llm.ts")
box("gem", 1320, 1124, 380, "ext", "Model providers",
    ["Gemini: agent, screen, translation", "OpenAI: reviewer, typed-value check ^", "OpenAI: label-claim check", "Only the two challenge keys"])

# ---------- arrows ----------
SP = pt("api", "r")[1]                      # the main left-to-right spine
def h(a, b, label, **k):                    # straight horizontal on a given y
    y = k.pop("y", SP); line([(pt(a, "r")[0], y), (pt(b, "l")[0], y)], label, **k)
def v(a, b, label, o=0.5, **k):
    x = pt(a, "b", o)[0]; line([(x, pt(a, "b")[1]), (x, pt(b, "t")[1])], label, **k)

h("caller", "api", "messages + state", dy=-18)
h("api", "agent", "one turn")
h("agent", "tools", "calls / results")
h("tools", "pre", "`submit_decision`", lp=0.62)
x = pt("api", "t")[0]
line([(x, pt("state", "t")[1]), (x, pt("api", "b")[1])], "verified, or rebuilt")
line([(x, pt("api", "t")[1]), (x, pt("screen", "b")[1])], "every message")
v("tools", "skills", "`load_protocol`", o=0.3)
x = 1675
line([(x, pt("tools", "b")[1]), (x, pt("records", "t")[1])], "`search_records`", lp=0.925)
v("pre", "reviewer", "gates pass"); v("reviewer", "post", "its answer")

# urgent: straight across the top
uy = pt("urgent", "l")[1]
line([(pt("screen", "r")[0], uy), (XB, uy)], "urgent", color=RED, lp=0.45)
# screen -> agent (dashed)
ax = pt("agent", "t", 0.4)[0]; sy = pt("screen", "r", 0.78)[1]
line([(pt("screen", "r")[0], sy), (ax, sy), (ax, ROW)], "open question holds any ending", seg=1, lp=0.45, dash=True)
# reply
ry = pt("out_ask", "l")[1]; tx = pt("tools", "t", 0.8)[0]
line([(tx, ROW), (tx, ry), (XB, ry)], "`reply`", seg=1, lp=0.55)
# refused loop (dashed)
px = pt("pre", "t", 0.3)[0]; ax2 = pt("agent", "t", 0.85)[0]; ly = 400
line([(px, ROW), (px, ly), (ax2, ly), (ax2, ROW)], "refused: what's missing", seg=1, lp=0.75, dash=True)
# decision out
lx = 2440; (x1, y1) = pt("post", "r", 0.22); dy_ = pt("out_dec", "l")[1]
line([(x1, y1), (lx, y1), (lx, dy_), (XB, dy_)], "agreed, not blocked", seg=0, lp=0.5)
# hand-off
line([(x1, hy), (XB, hy)], "no agreement / blocked", color=RED)
# first disagreement loop (dashed), back into the agent's right side
bx = pt("post", "b", 0.4)[0]; by = 1066; gx = 1250; (arx, ary) = pt("agent", "r", 0.86)
line([(bx, pt("post", "b")[1]), (bx, by), (gx, by), (gx, ary), (arx, ary)], "first disagreement / missing info", seg=1, lp=0.38, dash=True)
# model client footer
mx = pt("agent", "b", 0.3)[0]
line([(mx, pt("agent", "b")[1]), (mx, pt("llm", "t")[1])], "all model calls", lp=0.5)
my = pt("llm", "r")[1]
line([(pt("llm", "r")[0], my), (pt("gem", "l")[0], my)])

# ---------- legend ----------
leg = []
lx0 = 40
for k, t in [("model", "Model call"), ("code", "Code step"), ("store", "State / files"), ("ext", "Outside the harness"),
             ("fail", "Failure or forced exit"), ("exit", "Output")]:
    f, st, _ = KIND[k]
    leg.append(f'<rect x="{lx0}" y="88" width="20" height="15" rx="3" fill="{f}" stroke="{st}"/><text x="{lx0+28}" y="100" class="lg">{t}</text>')
    lx0 += 48 + len(t) * 7.6
PANEL = []
OV = []
S = {0: "#0a7fa8", 1: "#e0006c", 2: "#c2570a", 3: "#6d3fd1", 4: "#374151"}
def ring(x, y, w, h, st, tag, sw=4, tx=None, ty=None):
    col = S[st]
    OV.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="none" stroke="{col}" stroke-width="{sw}"/>')
    tx = x if tx is None else tx; ty = y if ty is None else ty
    OV.append(f'<rect x="{tx-20}" y="{ty-14}" width="40" height="28" rx="14" fill="{col}" stroke="#fff" stroke-width="2.5"/><text x="{tx}" y="{ty+5}" text-anchor="middle" class="ob">{tag}</text>')
def around(id, m=9): x, y, w, h = boxes[id]; return (x-m, y-m, w+2*m, h+2*m)
def row(id, i, n=1, has_path=True, x0=8, w=None):
    x, y, bw, h = boxes[id]; base = y + PAD + 13 + (19 if has_path else 0) + 6 + (i+1)*LH
    return (x + x0, base - 17, (w or bw - 2*x0), 25 + (n-1)*LH)
def B(id): return boxes[id]
# stage 0
ring(*around("records"), 0, "0a", tx=B("records")[0]-9, ty=B("records")[1]+30)
ring(*around("state"), 0, "0b", tx=B("state")[0]+B("state")[2]+9, ty=B("state")[1]+30)
r = row("tools", 0, 2); ring(*r, 0, "0c", sw=3, tx=r[0]+r[2], ty=r[1]+4)
x, y, w, h = B("pre"); ring(x+8, y+8, 300, 48, 0, "0d", sw=3, tx=x+308, ty=y+10)
# stage 1
ring(*around("screen"), 1, "1a", tx=B("screen")[0]+B("screen")[2]+9, ty=B("screen")[1]+70)
axx = pt("agent", "t", 0.4)[0]; ring(axx-134, 338, 250, 36, 1, "1b", sw=3, tx=axx-138, ty=356)
r = row("tools", 4); ring(*r, 1, "1c", sw=3, tx=r[0]+r[2], ty=r[1]+12)
# stage 2
ring(*around("skills", 10), 2, "2a", tx=B("skills")[0]+B("skills")[2]+10, ty=B("skills")[1]+40)
r = row("pre", 3, w=176); ring(*r, 2, "2b", sw=3, tx=r[0]-22, ty=r[1]+12)
# stage 3
r = row("agent", 4); ring(*r, 3, "3a", sw=3, tx=r[0]+r[2], ty=r[1]+12)
r = row("tools", 5); ring(*r, 3, "3b", sw=3, tx=r[0]+r[2], ty=r[1]+14)
ring(*around("handoff"), 3, "3c", tx=B("handoff")[0]+B("handoff")[2]-30, ty=B("handoff")[1]-9)
ring(*around("out_dec"), 3, "3d", tx=B("out_dec")[0]+B("out_dec")[2]-30, ty=B("out_dec")[1]-9)
# stage 4
ring(*around("reviewer"), 4, "4a", tx=B("reviewer")[0]+B("reviewer")[2]+9, ty=B("reviewer")[1]+40)
ring(*around("llm"), 4, "4b", tx=B("llm")[0]-9, ty=B("llm")[1]+30)
# legend
LX, LY, LW = 1775, 1110, 1025
OV.append(f'<rect x="{LX}" y="{LY}" width="{LW}" height="316" rx="10" fill="#fff" stroke="#cfcfcf"/>')
OV.append(f'<text x="{LX+18}" y="{LY+28}" class="oh">What changes, by stage of the refactor (being built, not live-tested)</text>')
ITEMS = [
 (0, "Stage 0 · Clean records once, split the facts", "0a records cleaned at load (voided, error, cancelled, preliminary, wrong patient) · 0b record facts and patient facts kept apart, one merge", "0c allergies already in records stop bouncing update_chart · 0d gates read typed fields only, free-text blood pressure parsers deleted"),
 (1, "Stage 1 · Safety lock and question rank", "1a screen finishes before any reply; its open question is kept in the signed state · 1b the hold becomes a lock: P0 goes first and alone", "1c reply style checks run last and trim only from the bottom of the rank P0 > P1 > P2"),
 (2, "Stage 2 · Catch-all before any decision", "2a one \"has anything changed?\" question for all 23 products, riding on the last must-know question · 2b so \"nothing still needed\" covers it", ""),
 (3, "Stage 3 · Endings masked, in a fixed order", "3a refusal counters replaced · 3b endings that are not legal are hidden that turn · 3c hand-off gated, last resort · 3d a provable decline can exit early", ""),
 (4, "Stage 4 · Reviewer reliability and clean-ups", "4a reviewer failure fixed on its own provider, no fall-back to the agent's · 4b label-claim check cost added to the ledger", ""),
]
yy = LY + 40
for st, head, l1, l2 in ITEMS:
    yy += 22
    OV.append(f'<rect x="{LX+18}" y="{yy-13}" width="16" height="16" rx="4" fill="{S[st]}"/><text x="{LX+42}" y="{yy}" class="ot" fill="{S[st]}">{esc(head)}</text>')
    for ln in (l1, l2):
        if ln: yy += 19; OV.append(f'<text x="{LX+42}" y="{yy}" class="os">{esc(ln)}</text>')
    yy += 5
print("legend ends", yy, LY+296)
leg.append(f'<path d="M{lx0+10},96 L{lx0+56},96" stroke="#444" stroke-width="1.7" stroke-dasharray="6 5"/><text x="{lx0+66}" y="100" class="lg">Return to the agent</text><text x="{lx0+230}" y="100" class="new" fill="{NEWC}">NEW</text><text x="{lx0+262}" y="100" class="lg">Changed since the earlier diagram</text>')

import textwrap
STEPS = [
 ("The caller sends everything", "The patient runner or web tester sends every message so far plus the signed state it got back last time. The server keeps nothing between calls."),
 ("The state is verified", "Code checks the signature and that the state belongs to this exact conversation. An edited, broken or mismatched state is dropped whole and the consult is rebuilt from the conversation. Records read earlier are searched again by the same exact rule."),
 ("The safety screen reads the message", "A separate model call on every patient message, started with the agent's first step. The agent cannot skip it. Urgent goes straight to urgent_care and overrides everything. An open warning-sign question holds any ending."),
 ("The agent runs the turn", "The model thinks in short steps and calls tools; code runs them and shows the results. At most 6 steps per message. An identical call is not run twice in a turn. A third identical refusal ends the turn with a code-written question; a second stuck turn in a row goes to hand-off."),
 ("Tools do the work, with code checks", "update_chart writes a typed value only with a quote found in the patient's messages; for pregnancy, breastfeeding and allergies a second model also checks the quote supports the value (contradicted, unclear or no answer: not recorded, tool error). search_records needs consent and an exact match. load_protocol opens one protocol file."),
 ("Exit A: a reply", "reply passes the reply check and the label-claim check, then returns the message with a new signed state. status: ask, the consult continues."),
 ("Gates before review", "submit_decision first runs code gates. A prescription needs Utah, 18+, consent, typed pregnancy / breastfeeding / allergies, nothing still needed and every message screened. Refused: the agent is told what is missing and continues."),
 ("The independent reviewer", "A model on a second provider (OpenAI; the agent runs on Gemini) sees the chart, the protocol criteria and the code pre-checks, never the agent's proposal. It grades each required item met, unmet or missing."),
 ("Gates after review, then Exit B: a decision", "Agent and reviewer must agree, with one retry. A prescription then passes the rules engine (records plus typed chart values, 12 of 23 products; the other 11 get a logged note only) and the label-claim check. Code writes the final message. status: decided."),
 ("Anything that cannot be recovered", "No reviewer answer, a second disagreement, a second stuck turn in a row, the rules engine blocking or breaking, lost records or any exception all end in a physician hand-off."),
]
PX, PY, PW = 2880, 130, 750
y = PY + 34
PANEL.append(f'<rect x="{PX}" y="{PY}" width="{PW}" height="{H-PY-23}" rx="10" fill="#ffffff" stroke="#d9d9d9"/>')
PANEL.append(f'<text x="{PX+24}" y="{y}" class="ph">How it works: one patient message, entry to exit</text>')
y += 16
for i, (t, body) in enumerate(STEPS, 1):
    y += 30
    PANEL.append(badge(PX + 38, y - 5, i) + f'<text x="{PX+64}" y="{y}" class="st">{esc(t)}</text>')
    for ln in textwrap.wrap(body, 93):
        y += 20.5
        PANEL.append(f'<text x="{PX+64}" y="{y:.1f}" class="sb">{esc(ln)}</text>')
    y += 4
y += 26
PANEL.append(f'<line x1="{PX+24}" y1="{y}" x2="{PX+PW-24}" y2="{y}" stroke="#e2e2e2"/>')
y += 30
PANEL.append(f'<text x="{PX+24}" y="{y}" class="st">Built but not committed yet (not drawn)</text>')
for ln in ["Blood pressure: pre-check uses only the typed patient reading; gate for estrogen methods",
           "Pregnancy: a test or belief alone is not enough; one follow-up for dates, else needs_more",
           "Reply checks: denials pass the doctor-claim check; plain why-we-ask reasons kept; limit 480"]:
    y += 22
    PANEL.append(f'<text x="{PX+24}" y="{y}" class="sb">•  {esc(ln)}</text>')
PANEL_END = y


svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" font-family="Inter, 'Helvetica Neue', Arial, sans-serif">
<defs><marker id="ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#444"/></marker>
<marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{RED}"/></marker>
<style>.bt{{font-size:16.5px;font-weight:700}}.bs{{font-size:11.5px;font-family:ui-monospace,Menlo,Consolas,monospace}}.bl{{font-size:14.5px}}.mono{{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em}}.al{{font-size:12.5px;font-weight:600}}.new{{font-size:9.5px;font-weight:800;letter-spacing:.08em}}.bn{{font-size:13px;font-weight:700;fill:#fff}}.st{{font-size:16px;font-weight:700;fill:#111}}.sb{{font-size:14.5px;fill:#333}}.ph{{font-size:19px;font-weight:800;fill:#111}}.ob{{font-size:14px;font-weight:800;fill:#fff}}.ot{{font-size:15.5px;font-weight:800}}.os{{font-size:13.5px;fill:#222}}.oh{{font-size:17px;font-weight:800;fill:#111}}.zl{{font-size:11.5px;font-weight:700;letter-spacing:.12em;fill:#8b8f96}}.lg{{font-size:13.5px;fill:#222}}.h1{{font-size:28px;font-weight:800;fill:#111}}.h2{{font-size:14.5px;fill:#444}}</style></defs>
<rect width="100%" height="100%" fill="#ffffff"/>
<text x="40" y="46" class="h1">Round 5 harness: what the execution-order refactor will change</text>
<text x="40" y="70" class="h2">Experimental branch (submissions/jeheon/harness). One patient message in, one reply or one decision out. The server keeps nothing between calls.</text>
{"".join(leg)}
{"".join(back)}
{"".join(arrows)}
{"".join(els)}
{"".join(labels)}
{"".join(OV)}
</svg>"""
open(sys.argv[1] if len(sys.argv) > 1 else "round5-refactor-map.svg", "w").write(svg)

print("panel ends", PANEL_END, "of", H)
