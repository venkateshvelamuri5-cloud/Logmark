"""End-to-end answer check: retrieval + the app's prompt + a local llama-server.

Replays the app's document-chat prompt path for each question and scores the
model's answer:
  - answerable: answer contains the expected fact (`fact` regex) and, for the
    new path, cites a passage like [1]
  - not answerable: answer is the exact "couldn't find" reply

--path new  : new engine via the HTTP API (found gate, cited context) + new grounding rules
--path old  : old engine via CLI (bare paragraphs) + the app's old non-strict instructions

Usage:
  python answer_eval.py --path new --engine http://127.0.0.1:8091 --corpus chat_session_test
  python answer_eval.py --path old --exe <old logmark-core.exe> --root <old corpus root> --corpus labour
"""
import argparse
import json
import os
import re
import subprocess
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
NOT_FOUND = "I couldn't find this in the attached documents."
BASE = "You are a helpful AI assistant."
OLD_INSTRUCTIONS = ("INSTRUCTIONS: Answer using the KNOWLEDGE BASE, any ATTACHED DOCUMENTS/WEBPAGES, or WEB SEARCH RESULTS "
                    "as your primary source. Cite sources where possible. If they have partial info, supplement with general "
                    "knowledge where needed.")
NEW_INSTRUCTIONS = (
    "GROUNDING RULES (mandatory):\n"
    "1. Answer ONLY from the numbered passages in ATTACHED DOCUMENT PASSAGES above. Do not use general knowledge, other laws, other countries or assumptions.\n"
    "2. After every sentence that states a fact, cite the passage number(s) it came from in square brackets, e.g. [1] or [2][3].\n"
    "3. Quote numbers, durations, amounts and section numbers exactly as written in the passages.\n"
    f"4. If the passages do not contain the answer, reply exactly: \"{NOT_FOUND}\" and nothing else.\n"
    "5. If the passages answer only part of the question, answer that part with citations and say which part is not covered.")

FACTS = {
    "maternity_period": r"twenty[- ]six|\b26\b",
    "creche_visits": r"\bfour\b|\b4\b",
    "union_members": r"\bseven\b|\b7\b",
    "fte_gratuity": r"one year|1 year|\bone\b.*\byear",
    "overtime_rate": r"twice|double|2x|two times",
    "strike_notice": r"sixty|\b60\b",
    "bonus_deadline": r"eight months|8 months",
    "standing_orders": r"three hundred|\b300\b",
}


def post(url, body, timeout=600):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def chat(llm, system, user, temperature):
    out = post(llm + "/v1/chat/completions", {
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "temperature": temperature, "max_tokens": 400, "repeat_penalty": 1.15, "stream": False,
    })
    return out["choices"][0]["message"]["content"].strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--path", choices=["new", "old"], required=True)
    ap.add_argument("--llm", default="http://127.0.0.1:49160")
    ap.add_argument("--engine", default="http://127.0.0.1:8091")
    ap.add_argument("--exe")
    ap.add_argument("--root")
    ap.add_argument("--corpus", default="chat_session_test")
    ap.add_argument("--ctx", type=int, default=4096)
    ap.add_argument("--top-k", type=int, default=8)
    ap.add_argument("--expand", type=int, default=1)
    ap.add_argument("--budget", type=int)
    ap.add_argument("--in-user", action="store_true", help="put passages in the user turn, right before the question")
    ap.add_argument("--json")
    a = ap.parse_args()

    qs = json.load(open(os.path.join(HERE, "labour_codes_questions.json"), encoding="utf-8"))
    rows = []
    for i, q in enumerate(qs):
        header = "[Attached File: Four_Labour_Codes.pdf]\n\n" if i == 0 else ""
        t = time.time()
        if a.path == "new":
            # Same budget arithmetic as the app: ctx - answer - safety - instructions - question - history reserve.
            max_out = min(1024, int(a.ctx * 0.4))
            budget = max(400, min(4096, a.ctx - max_out - 256 - 260 - 30 - min(1024, int(a.ctx * 0.15)) - 128))
            res = post(a.engine + "/api/ephemeral/query", {"query": q["q"], "corpus": a.corpus, "top_k": a.top_k, "expand": a.expand, "max_context_tokens": a.budget or budget})["result"]
            if not res["found"]:
                answer, called = NOT_FOUND, False
            else:
                block = "=== ATTACHED DOCUMENT PASSAGES ===\n" + res["context"] + "\n=== END ATTACHED DOCUMENT PASSAGES ==="
                if a.in_user:
                    system = BASE + "\n\n" + NEW_INSTRUCTIONS
                    user = block + "\n\n" + header + "Question: " + q["q"] + "\nAnswer from the passages above and cite them like [1]."
                else:
                    system = BASE + "\n\n" + block + "\n\n" + NEW_INSTRUCTIONS
                    user = header + q["q"]
                answer, called = chat(a.llm, system, user, 0.1), True
        else:
            env = dict(os.environ, LOGMARK_MODEL_DIR=os.path.normpath(os.path.join(HERE, "..", "resources", "models")))
            p = subprocess.run([a.exe, "search", "-c", a.corpus, "-q", q["q"], "-k", "5", "--root", a.root], capture_output=True, text=True, encoding="utf-8", env=env)
            hits = json.loads(p.stdout)["result"]["hits"]
            content = "Context from attached documents:\n" + "\n\n".join(h["text"] for h in hits) + "\n\n"
            content = content[: int(2048 * 3.5)]  # old fixed ~2,048-token budget
            system = BASE + "\n\n=== ATTACHED DOCUMENTS ===\n\n[File: Four_Labour_Codes.pdf (PDF)]\n" + content + "\n=== END ATTACHED DOCUMENTS ===\n\n" + OLD_INSTRUCTIONS
            answer, called = chat(a.llm, system, header + q["q"], 0.1), True
        secs = time.time() - t

        if q["answerable"]:
            fact = bool(re.search(FACTS[q["id"]], answer, re.I))
            cited = bool(re.search(r"\[\d+\]", answer))
            refused = NOT_FOUND.lower()[:20] in answer.lower()
            ok = fact and not refused and (cited or a.path == "old")
        else:
            fact = cited = None
            refused = NOT_FOUND.lower()[:20] in answer.lower()
            ok = refused
        rows.append({"id": q["id"], "answerable": q["answerable"], "ok": ok, "fact": fact, "cited": cited,
                     "model_called": called, "secs": round(secs, 1), "answer": answer})
        print(f"{'PASS' if ok else 'FAIL'} {q['id']:18} {secs:5.1f}s fact={fact} cited={cited} :: {answer[:160]!r}", flush=True)

    ans = [r for r in rows if r["answerable"]]
    off = [r for r in rows if not r["answerable"]]
    print(f"answerable correct: {sum(r['ok'] for r in ans)}/{len(ans)}   off-topic refused: {sum(r['ok'] for r in off)}/{len(off)}")
    if a.json:
        json.dump(rows, open(a.json, "w", encoding="utf-8"), indent=1)


if __name__ == "__main__":
    main()
