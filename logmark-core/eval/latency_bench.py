"""Latency benchmark for Logmark document Q&A.

For each question: fetch passages from logmark-core (like the app does), build a
grounded prompt, stream the answer from an OpenAI-compatible server, and time
retrieval, time to first token, decode speed and total time.
"""
import argparse, json, time, urllib.request, statistics

ENGINE = "http://127.0.0.1:8090/api/ephemeral/query"
CORPUS = "chat_session_1791464733803"
QUESTIONS = [
    "For how long can a woman receive maternity benefit?",
    "How many members are needed to apply for registration of a trade union?",
    "When do fixed-term employees become eligible for gratuity?",
    "At what rate must overtime work be paid?",
    "How many times a day can a mother visit the creche?",
    "I am a fixed-term employee who joined 7 months ago. Am I eligible for gratuity?",
]
SYSTEM = """You are Logmark, a careful assistant for business documents.
Answer ONLY from the ATTACHED DOCUMENT PASSAGES below. Cite the file and page for every fact, like (Four_Labour_Codes.pdf, p. 12).
If the passages do not contain the answer, reply exactly: "I couldn't find that in the attached documents."
Be concise: answer in 2-4 sentences unless the user asks for detail. Do not invent numbers, names or dates.
"""


RULES = ('GROUNDING RULES (mandatory):\n'
  '1. Use ONLY the facts, rules and numbers in the numbered passages above. Do not use general knowledge or outside facts.\n'
  '2. Questions often describe a situation (for example "I joined 7 months ago..."). Answer them by applying the rules in the passages to that situation: calculate, compare or check eligibility, showing your working step by step.\n'
  '3. Cite the passage number for each rule you use, e.g. [1] or [2][3]. Quote numbers exactly as written.\n'
  '4. If the question leaves out a detail you need, say what you assumed.\n'
  '5. If the passages cover only part of the question, answer that part and say which part is not covered.\n'
  '6. Only if no passage relates to the question at all, reply exactly: "I couldn\'t find that in the attached documents."')


def post(url, body, stream=False):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    return urllib.request.urlopen(req, timeout=600)


def retrieve(q, budget, top_k):
    t = time.perf_counter()
    d = json.load(post(ENGINE, {"query": q, "corpus": CORPUS, "top_k": top_k, "max_context_tokens": budget}))
    return d["result"]["context"], time.perf_counter() - t


def ask(server, model, q, ctx, max_tokens, extra=None):
    msgs = [
        {"role": "system", "content": "You are a helpful AI assistant.\n\n=== ATTACHED DOCUMENT PASSAGES ===\n" + ctx + "\n=== END ATTACHED DOCUMENT PASSAGES ===\n\n" + RULES},
        {"role": "user", "content": q},
    ]
    body = {"messages": msgs, "temperature": 0.1, "max_tokens": max_tokens, "stream": True,
            "stream_options": {"include_usage": True}}
    if model:
        body["model"] = model
    body.update(extra or {})
    t0 = time.perf_counter()
    r = post(server, body, stream=True)
    ttft = None
    text = ""
    usage = None
    timings = None
    for raw in r:
        line = raw.decode("utf-8", "ignore").strip()
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            break
        try:
            j = json.loads(data)
        except Exception:
            continue
        if j.get("usage"):
            usage = j["usage"]
        if j.get("timings"):
            timings = j["timings"]
        for c in j.get("choices") or []:
            piece = (c.get("delta") or {}).get("content") or ""
            if piece:
                if ttft is None:
                    ttft = time.perf_counter() - t0
                text += piece
    total = time.perf_counter() - t0
    ptok = (usage or {}).get("prompt_tokens") or (timings or {}).get("prompt_n")
    ctok = (usage or {}).get("completion_tokens") or (timings or {}).get("predicted_n")
    decode = (ctok - 1) / (total - ttft) if ctok and ttft and total > ttft else None
    return dict(ttft=ttft, total=total, prompt_tokens=ptok, out_tokens=ctok, decode_tps=decode, text=text)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", default="http://127.0.0.1:49170/v1/chat/completions")
    ap.add_argument("--model", default="")
    ap.add_argument("--budget", type=int, default=4096)
    ap.add_argument("--top-k", type=int, default=8)
    ap.add_argument("--max-tokens", type=int, default=300)
    ap.add_argument("--label", default="run")
    ap.add_argument("--n", type=int, default=4)
    ap.add_argument("--show", action="store_true")
    ap.add_argument("--extra", default="{}")
    a = ap.parse_args()
    # warm-up (model load / first-request cost is not what users feel every time)
    ctx, _ = retrieve(QUESTIONS[0], a.budget, a.top_k)
    ask(a.server, a.model, "Say OK.", ctx[:200], 4, json.loads(a.extra))
    rows = []
    for q in QUESTIONS[: a.n]:
        ctx, rt = retrieve(q, a.budget, a.top_k)
        res = ask(a.server, a.model, q, ctx, a.max_tokens, json.loads(a.extra))
        res["retrieval"] = rt
        rows.append(res)
        print(f"  {q[:50]:50s} retr {rt:5.2f}s  prompt {res['prompt_tokens']}  ttft {res['ttft']:6.2f}s  "
              f"out {res['out_tokens']}  {res['decode_tps'] or 0:5.1f} tok/s  total {res['total']+rt:6.2f}s", flush=True)
        if a.show:
            print("    ->", res["text"].replace("\n", " ")[:300])
    med = lambda k: statistics.median([r[k] for r in rows if r[k] is not None])
    summary = dict(label=a.label, prompt_tokens=med("prompt_tokens"), ttft=med("ttft"), decode_tps=med("decode_tps"),
                   out_tokens=med("out_tokens"), total=statistics.median([r["total"] + r["retrieval"] for r in rows]))
    print("SUMMARY", json.dumps(summary))


if __name__ == "__main__":
    main()
