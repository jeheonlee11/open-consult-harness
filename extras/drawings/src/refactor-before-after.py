"""Before / after of the the execution-order refactor, before and after. Run: python3 change.py out.svg ; node shot-check.js out.svg 2"""
import html, sys
KIND = {"model": ("#fdebd0", "#c98f3c", "#3a2a10"), "code": ("#e3f4ec", "#5aa583", "#12301f"),
        "store": ("#dce9fb", "#5d86c4", "#122544"), "exit": ("#ffffff", "#2f7d4f", "#12301f")}
W, H = 2480, 1290
RED, INK = "#a8443a", "#444"
esc = lambda t: html.escape(t, quote=False)
def rich(t): return "".join(f'<tspan class="mono">{esc(p)}</tspan>' if i % 2 else esc(p) for i, p in enumerate(t.split("`")))
out = []
BW, BH, LX, RX, MX = 900, 158, 70, 1510, 1240
def box(x, y, kind, title, lines, bad=None):
    f, s, ink = KIND[kind]
    g = [f'<g data-box="{title}{x}"><rect x="{x}" y="{y}" width="{BW}" height="{BH}" rx="6" fill="{f}" stroke="{s}" stroke-width="1.4"/>',
         f'<text x="{x+20}" y="{y+33}" class="bt" fill="{ink}">{rich(title)}</text>']
    for i, ln in enumerate(lines):
        yy = y + 62 + i * 23
        mark = "✕" if bad else "✓"
        g.append(f'<text x="{x+20}" y="{yy}" class="mk" fill="{RED if bad else "#2f7d4f"}">{mark}</text><text x="{x+42}" y="{yy}" class="bl" fill="{ink}">{rich(ln)}</text>')
    out.append("".join(g) + "</g>")
ROWS = [
 ("store", "Stage 0 · Records and facts", 0, "Run 6: voided blood pressure · 27 allergy bounces",
  ["Voided, cancelled or error entries can reach the gates and reviewer", "Record facts and patient facts sit in one bucket", "Old parsers read blood pressure out of free text", "`update_chart` bounces allergies that are already in the records"],
  ["Records cleaned once at load: voided, entered in error, cancelled, preliminary, wrong patient removed", "`record_facts` and `patient_facts` kept apart; one typed merge, patient-confirmed value wins", "Free-text blood pressure parsers deleted; every gate reads typed fields only", "Allergies already in the records no longer bounce; still confirmed before prescribing"]),
 ("model", "Stage 1 · Safety screen and question order", 1, "Run 6: torsion sent to a routine hand-off",
  ["The screen's question is advice, and the next message can overwrite it", "Style checks (too many questions, length) can drop it", "No fixed order between safety, clinical and identity questions"],
  ["The screen finishes before any reply or decision is sent", "Its open warning question stays in the signed state until answered", "Rank: P0 safety > P1 must-know and red flags > P2 identity and intake. P0 goes first and alone", "Style checks run last and trim only from the bottom; never P0, never the product's name"]),
 ("code", "Stage 2 · Catch-all before any prescribe or decline", 2, "Runs 3 and 4: test timing, outside lab",
  ["\"Anything changed since the lab?\" exists for two products only", "A new illness or outside lab can stay unasked"],
  ["One catch-all question for all 23 products: has anything changed, anything else to know?", "It rides on the last must-know question, so no extra turn", "New illness, outside lab or unclear test timing: resolved or handed off before prescribing"]),
 ("code", "Stage 3 · Endings offered to the agent", 3, "Run 6: torsion · rifampin · Wegovy",
  ["Any ending can be attempted; refusals are counted", "After two refusals `needs_more` gets through", "A question about doctors triggers a hand-off", "Routine vitals are asked before a provable decline"],
  ["Endings that are not legal are hidden from the model that turn", "Order: `urgent_care` > provable `decline` > `prescribe` > `needs_more` > hand-off (last resort)", "P0 open: only `reply` or `urgent_care`. Must-know question unasked: no `needs_more`", "Doctor questions are answered in `reply`; hand-off only on explicit refusal or a system error"]),
 ("model", "Stage 4 · Reviewer reliability and clean-ups", 4, "Run 6: 3 of 15 reviewer calls failed",
  ["3 of 15 Gemini reviewer calls failed in run 6", "Label-claim check cost is missing from the ledger", "Fuzzers exit silently when the folder path has spaces"],
  ["Root cause fixed on Gemini; no fall-back to the agent's provider", "Ledger includes the label-claim check cost", "Fuzzers run on paths with spaces and report their counts"]),
]
Y0, GAP = 205, 215
# zones
zh = Y0 + GAP * 4 + BH + 40 - 130
out.insert(0, f'<rect x="{LX-30}" y="130" width="{BW+60}" height="{zh}" rx="10" fill="#fbf6f5" stroke="#e6cfcb"/><text x="{LX-12}" y="158" class="zl">BEFORE · WHAT BLIND RUN 6 HIT</text>'
              f'<rect x="{RX-30}" y="130" width="{BW+60}" height="{zh}" rx="10" fill="#f4f9f6" stroke="#5aa583" stroke-dasharray="8 6" stroke-width="1.4"/><text x="{RX-12}" y="158" class="zl">AFTER · ONE FIXED ORDER OF OPERATIONS</text>'
              f'<rect x="{RX+BW-290}" y="141" width="302" height="26" rx="13" fill="#b4530a"/><text x="{RX+BW-139}" y="159" text-anchor="middle" class="wn">BEING BUILT · NOT LIVE-TESTED</text>')
for i, (kind, title, n, miss, before, after) in enumerate(ROWS):
    y = Y0 + i * GAP
    box(LX, y, kind, title, before, bad=True); box(RX, y, kind, title, after)
    cy = y + BH / 2
    out.append(f'<path d="M{LX+BW+30},{cy} L{RX-36},{cy}" stroke="{INK}" stroke-width="1.7" marker-end="url(#ar)"/>')
    out.append(f'<g class="lab"><rect x="{MX-165}" y="{cy-34}" width="330" height="68" rx="8" fill="#fff" stroke="#cfcfcf"/>'
               f'<circle cx="{MX-135}" cy="{cy-10}" r="14" fill="#1f2937"/><text x="{MX-135}" y="{cy-5}" text-anchor="middle" class="bn">{n}</text>'
               f'<text x="{MX-112}" y="{cy-5}" class="ct">Stage {n}</text><text x="{MX-151}" y="{cy+19}" class="ms">{esc(miss)}</text></g>')
    if i < 4:
        for x in (LX, RX):
            out.append(f'<path d="M{x+BW/2},{y+BH} L{x+BW/2},{y+GAP-2}" stroke="{INK}" stroke-width="1.7" marker-end="url(#ar)"/>')
svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" font-family="Inter, 'Helvetica Neue', Arial, sans-serif">
<defs><marker id="ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{INK}"/></marker>
<style>.bt{{font-size:17px;font-weight:700}}.bl{{font-size:15px}}.mk{{font-size:14px;font-weight:700}}.mono{{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em}}.zl{{font-size:12px;font-weight:700;letter-spacing:.12em;fill:#8b8f96}}.wn{{font-size:11.5px;font-weight:800;letter-spacing:.08em;fill:#fff}}.bn{{font-size:13px;font-weight:700;fill:#fff}}.ct{{font-size:15px;font-weight:700;fill:#111}}.ms{{font-size:12.5px;fill:#555}}.lg{{font-size:13.5px;fill:#222}}.h1{{font-size:28px;font-weight:800;fill:#111}}.h2{{font-size:14.5px;fill:#444}}</style></defs>
<rect width="100%" height="100%" fill="#fff"/>
<text x="40" y="46" class="h1">Round 5 harness: the execution-order refactor, before and after</text>
<text x="40" y="70" class="h2">Stages run top to bottom in this order. Left is the code that gave 8 of 12 with a missed emergency in blind run 6. Right is being built offline and has not been tested live.</text>
<rect x="40" y="88" width="20" height="15" rx="3" fill="#fdebd0" stroke="#c98f3c"/><text x="68" y="100" class="lg">Model call</text>
<rect x="170" y="88" width="20" height="15" rx="3" fill="#e3f4ec" stroke="#5aa583"/><text x="198" y="100" class="lg">Code step</text>
<rect x="296" y="88" width="20" height="15" rx="3" fill="#dce9fb" stroke="#5d86c4"/><text x="324" y="100" class="lg">State / files</text>
<rect x="436" y="88" width="20" height="15" rx="3" fill="#fff" stroke="#2f7d4f"/><text x="464" y="100" class="lg">Output</text>
{"".join(out)}
</svg>'''
open(sys.argv[1], "w").write(svg)
