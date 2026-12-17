"""Retrieval evaluation for logmark-core.

Indexes a document (optional), runs every question in a question file through
`logmark-core search`, and reports:
  - hit@k: a returned passage contains all of the question's `must` patterns
  - page@k: a returned passage's page range covers one of the expected pages
  - found accuracy: found=true for answerable, found=false for the rest
    (only for engines that report `found`)

Usage:
  python run_eval.py --exe ..\\target\\release\\logmark-core.exe --root C:\\tmp\\eval --corpus labour \
      --index "..\\.tmp\\Four_Labour_Codes (1).pdf" [--search-args "--no-rerank"] [--json out.json]
"""
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def run(exe, args, env):
    p = subprocess.run([exe] + args, capture_output=True, text=True, encoding="utf-8", env=env)
    try:
        return json.loads(p.stdout)
    except json.JSONDecodeError:
        sys.exit(f"Bad output from {' '.join(args)}:\n{p.stdout}\n{p.stderr}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", required=True)
    ap.add_argument("--root", required=True)
    ap.add_argument("--corpus", default="labour")
    ap.add_argument("--index")
    ap.add_argument("--questions", default=os.path.join(HERE, "labour_codes_questions.json"))
    ap.add_argument("--top-k", type=int, default=5)
    ap.add_argument("--search-args", default="")
    ap.add_argument("--json")
    a = ap.parse_args()

    env = dict(os.environ)
    env.setdefault("LOGMARK_MODEL_DIR", os.path.normpath(os.path.join(HERE, "..", "resources", "models")))

    if a.index:
        t = time.time()
        out = run(a.exe, ["index", "-c", a.corpus, "-p", a.index, "--root", a.root], env)
        print(f"index: {time.time() - t:.1f}s, status={out.get('status')}, chunks={out.get('chunk_count')}")

    qs = json.load(open(a.questions, encoding="utf-8"))
    rows = []
    for q in qs:
        t = time.time()
        args = ["search", "-c", a.corpus, "-q", q["q"], "-k", str(a.top_k), "--root", a.root] + shlex.split(a.search_args)
        res = run(a.exe, args, env)["result"]
        ms = (time.time() - t) * 1000
        hits = res.get("hits", [])
        hit_rank = page_rank = None
        if q["answerable"]:
            pats = [re.compile(p, re.I) for p in q["must"]]
            for h in hits:
                text = " ".join(h["text"].split())
                if hit_rank is None and all(p.search(text) for p in pats):
                    hit_rank = h["rank"]
                start = h.get("page")
                end = h.get("page_end") or start
                if page_rank is None and start is not None and any(start <= p <= end for p in q["pages"]):
                    page_rank = h["rank"]
        rows.append({
            "id": q["id"], "answerable": q["answerable"], "hit_rank": hit_rank, "page_rank": page_rank,
            "found": res.get("found"), "confidence": res.get("confidence"), "mode": res.get("mode"),
            "words": sum(len(h["text"].split()) for h in hits), "ms": round(ms),
            "top": [h.get("page") for h in hits[:3]], "unknown": res.get("unknown_terms", []),
        })

    ans = [r for r in rows if r["answerable"]]
    print(f"{'id':18} {'ans':4} {'hit':4} {'page':4} {'found':6} {'conf':7} {'words':6} {'ms':6} top")
    for r in rows:
        conf = "" if r["confidence"] is None else f"{r['confidence']:.3f}"
        print(f"{r['id']:18} {str(r['answerable'])[0]:4} {str(r['hit_rank'] or '-'):4} {str(r['page_rank'] or '-'):4} "
              f"{str(r['found']):6} {conf:7} {r['words']:<6} {r['ms']:<6} {r['top']} {r['unknown']}")
    hit = sum(r["hit_rank"] is not None for r in ans)
    page = sum(r["page_rank"] is not None for r in ans)
    print(f"hit@{a.top_k}: {hit}/{len(ans)}   page@{a.top_k}: {page}/{len(ans)}   mode: {rows[0]['mode']}")
    if rows[0]["found"] is not None:
        ok = sum((r["found"] is True) == r["answerable"] for r in rows)
        print(f"found accuracy: {ok}/{len(rows)}")
    if a.json:
        json.dump(rows, open(a.json, "w", encoding="utf-8"), indent=1)


if __name__ == "__main__":
    main()
