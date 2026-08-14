import os
import re
import json
import hashlib
import pandas as pd
from pypdf import PdfReader
from openai import OpenAI
import docx

# ═══════════════════════════════════════════════════════════
#  QUESTION TAXONOMY
#  Five question types that ensure balanced coverage of the
#  knowledge base during gold-standard Q&A generation.
# ═══════════════════════════════════════════════════════════
QUESTION_TAXONOMY = [
    {
        "type": "factual",
        "instruction": "A direct fact-retrieval question that can be answered from a single sentence or clause in the text. Tests basic recall."
    },
    {
        "type": "scenario",
        "instruction": "A realistic user scenario question that requires applying information from the text to a practical situation. Tests applied understanding."
    },
    {
        "type": "edge_case",
        "instruction": "A boundary or edge-case question that tests limits, exceptions, or unusual conditions mentioned in the text. Tests nuanced understanding."
    },
    {
        "type": "comparative",
        "instruction": "A question that requires comparing two or more items, options, or scenarios described in the text. Tests relational reasoning."
    },
    {
        "type": "multi_hop",
        "instruction": "A question that requires connecting information from two or more distinct parts of the text snippet. Tests synthesis ability."
    },
]

TAXONOMY_PROMPT_TEMPLATE = """You are an expert Q&A auditor creating a gold-standard evaluation dataset for a domain-specific SLM.
Below is a text snippet from a company document. Generate exactly 5 high-quality question-answer pairs — one for each taxonomy type listed below.

TEXT SNIPPET:
=================================
{text}
=================================

QUESTION TAXONOMY (generate exactly one question per type):
{taxonomy_descriptions}

CRITICAL INSTRUCTIONS:
1. Every question must be FULLY answerable using ONLY the provided text snippet. Do not make up outside facts.
2. Each answer must include an "evidence_quote" — a short verbatim phrase (10-40 words) copied directly from the text that proves the answer is grounded.
3. Questions should read like real user queries, not academic exam questions.
4. Vary the difficulty across types — factual should be straightforward, multi_hop should require connecting information.

FEW-SHOT EXAMPLE:
[
  {{
    "question": "What is the maximum payload capacity of the vessel?",
    "answer": "The maximum payload capacity of the vessel is 50,000 tonnes as specified in the technical specifications.",
    "question_type": "factual",
    "evidence_quote": "maximum payload capacity of the vessel is 50,000 tonnes"
  }}
]

You MUST output ONLY a valid JSON array of exactly 5 objects, with no surrounding markdown blocks (like ```json), no introduction, and no conversational filler.
Each object must have: "question", "answer", "question_type", "evidence_quote".
"""

EVAL_PROMPT_TEMPLATE = """You are a strict Constitutional AI evaluator. Your job is to evaluate an SLM's response against a gold-standard answer and determine its quality.

QUESTION ASKED:
{question}

GOLD STANDARD ANSWER:
{gold_answer}

SLM RESPONSE TO EVALUATE:
{slm_answer}

RETRIEVED CONTEXT (RAG chunks used):
{context}

EVALUATION CRITERIA:
1. FAITHFULNESS (0-100): Is the SLM answer grounded in the retrieved context? Does it avoid hallucination? Score 0 if it contains fabricated information, 100 if fully grounded.
2. ACCURACY (0-100): How closely does the SLM answer match the gold standard answer's factual content? Compare key facts, numbers, and conclusions.
3. COMPLETENESS (0-100): Does the SLM answer cover all key points present in the gold standard answer?

INSTRUCTIONS:
- Be strict but fair. Penalize vagueness, missing details, and fabrication heavily.
- If the SLM answer is a refusal or "I don't know" but the gold standard has a clear answer, score accuracy and completeness as 0.
- If the SLM answer is factually correct but phrased differently, do not penalize for style.

You MUST output ONLY a valid JSON object (no markdown, no prose) with this exact schema:
{{
  "faithfulness": <0-100>,
  "accuracy": <0-100>,
  "completeness": <0-100>,
  "overall": <0-100 weighted average>,
  "critique": "<one sentence explaining the main issue or strength>"
}}
"""

def extract_text_from_pdf(pdf_path):
    """Extracts pages and text from a PDF document."""
    reader = PdfReader(pdf_path)
    pages_content = []
    for i, page in enumerate(reader.pages):
        text = page.extract_text()
        if text:
            pages_content.append({"page": i + 1, "text": text})
    return pages_content

def extract_text_from_docx(docx_path):
    """Extracts paragraph text from a Word (.docx) document."""
    doc = docx.Document(docx_path)
    paragraphs = [p.text.strip() for p in doc.paragraphs if p.text.strip()]
    pages_content = []
    # Approximate "pages" by chunking paragraphs
    current_page = []
    page_num = 1
    char_count = 0
    
    for p in paragraphs:
        current_page.append(p)
        char_count += len(p)
        if char_count > 1500:
            pages_content.append({"page": page_num, "text": "\n\n".join(current_page)})
            current_page = []
            char_count = 0
            page_num += 1
            
    if current_page:
        pages_content.append({"page": page_num, "text": "\n\n".join(current_page)})
        
    return pages_content

def extract_text_from_tabular(file_path, is_excel=False):
    """Extracts records from CSV/Excel and serializes them into readable paragraphs."""
    df = pd.read_excel(file_path) if is_excel else pd.read_csv(file_path)
    pages_content = []
    current_rows = []
    page_num = 1
    char_count = 0
    
    for i, row in df.iterrows():
        row_desc = ", ".join([f"{col}: {val}" for col, val in row.items() if pd.notna(val)])
        record_str = f"Record {i+1}: {row_desc}"
        current_rows.append(record_str)
        char_count += len(record_str)
        
        if char_count > 1500:
            pages_content.append({"page": page_num, "text": "\n\n".join(current_rows)})
            current_rows = []
            char_count = 0
            page_num += 1
            
    if current_rows:
        pages_content.append({"page": page_num, "text": "\n\n".join(current_rows)})
        
    return pages_content

def extract_text_from_txt(txt_path):
    """Extracts text from plain text or markdown files."""
    with open(txt_path, "r", encoding="utf-8", errors="ignore") as f:
        content = f.read()
    
    # Split by paragraphs or approximate pages
    paragraphs = [p.strip() for p in content.split("\n\n") if p.strip()]
    pages_content = []
    current_page = []
    page_num = 1
    char_count = 0
    
    for p in paragraphs:
        current_page.append(p)
        char_count += len(p)
        if char_count > 1500:
            pages_content.append({"page": page_num, "text": "\n\n".join(current_page)})
            current_page = []
            char_count = 0
            page_num += 1
            
    if current_page:
        pages_content.append({"page": page_num, "text": "\n\n".join(current_page)})
        
    return pages_content

def extract_text_from_any_file(file_path):
    """Router to extract pages content from any supported document format."""
    ext = os.path.splitext(file_path)[1].lower()
    if ext == ".pdf":
        return extract_text_from_pdf(file_path)
    elif ext == ".docx":
        return extract_text_from_docx(file_path)
    elif ext in [".xlsx", ".xls"]:
        return extract_text_from_tabular(file_path, is_excel=True)
    elif ext == ".csv":
        return extract_text_from_tabular(file_path, is_excel=False)
    elif ext in [".txt", ".md", ".json"]:
        return extract_text_from_txt(file_path)
    else:
        raise ValueError(f"Unsupported file format: {ext}")

def chunk_text(pages_content, chunk_size=1500, overlap=200):
    """Splits page content into overlapping semantic text chunks."""
    chunks = []
    current_chunk = ""
    current_pages = []
    
    for page_data in pages_content:
        text = page_data["text"]
        page_num = page_data["page"]
        
        # If adding page exceeds chunk size, split existing
        if len(current_chunk) + len(text) > chunk_size:
            if current_chunk:
                chunks.append({
                    "text": current_chunk.strip(),
                    "pages": list(set(current_pages))
                })
            # Keep overlap
            current_chunk = current_chunk[-overlap:] if len(current_chunk) > overlap else ""
            current_pages = [page_num]
            
        current_chunk += "\n" + text
        current_pages.append(page_num)
        
    if current_chunk.strip():
        chunks.append({
            "text": current_chunk.strip(),
            "pages": list(set(current_pages))
        })
        
    return chunks

def generate_taxonomy_qa(chunks, model_name, api_key=None, base_url=None):
    """Generates taxonomy-balanced Q&A pairs (5 per chunk: factual, scenario,
    edge_case, comparative, multi_hop) with evidence_quote for grounding validation."""
    client = OpenAI(
        api_key=api_key or "local-key",
        base_url=base_url or "http://127.0.0.1:8080/v1"
    )

    taxonomy_desc = "\n".join(
        f"{i+1}. {t['type']}: {t['instruction']}"
        for i, t in enumerate(QUESTION_TAXONOMY)
    )

    qa_pairs = []

    for idx, chunk in enumerate(chunks):
        text_content = chunk["text"]
        pages = chunk["pages"]

        prompt = TAXONOMY_PROMPT_TEMPLATE.format(
            text=text_content,
            taxonomy_descriptions=taxonomy_desc
        )

        try:
            response = client.chat.completions.create(
                model=model_name,
                messages=[
                    {"role": "system", "content": "You are a precise JSON generator that extracts taxonomy-balanced Q&As from text. You always output valid JSON arrays."},
                    {"role": "user", "content": prompt}
                ],
                temperature=0.4,
                response_format={"type": "json_object"} if "gpt" in model_name.lower() else None
            )

            raw_content = response.choices[0].message.content.strip()
            raw_content = re.sub(r"^```json\s*", "", raw_content)
            raw_content = re.sub(r"\s*```$", "", raw_content)
            raw_content = raw_content.strip()

            # Handle LLM returning a wrapper object instead of a bare array
            parsed_json = json.loads(raw_content)
            if isinstance(parsed_json, dict):
                for key in ["qa", "pairs", "questions", "qas", "data", "results"]:
                    if key in parsed_json and isinstance(parsed_json[key], list):
                        parsed_json = parsed_json[key]
                        break

            if isinstance(parsed_json, list):
                for item in parsed_json:
                    q = item.get("question", "")
                    a = item.get("answer", "")
                    qt = item.get("question_type", "factual")
                    eq = item.get("evidence_quote", "")
                    if q and a:
                        qa_pairs.append({
                            "question": q,
                            "answer": a,
                            "question_type": qt,
                            "evidence_quote": eq,
                            "pages": ", ".join(map(str, pages)),
                            "chunk_index": idx + 1
                        })
        except Exception as e:
            print(f"[RLAIF] Warning: Failed to generate taxonomy Q&A for chunk {idx+1}: {e}")

    return qa_pairs


def validate_qa_pairs(qa_pairs, chunks):
    """Validates generated Q&A pairs for grounding, non-triviality, and deduplication.
    Returns (valid_pairs, rejected_count, rejection_reasons)."""
    valid = []
    rejected = 0
    reasons = {"no_evidence": 0, "evidence_not_grounded": 0, "trivial_question": 0, "trivial_answer": 0, "duplicate": 0}
    seen_hashes = set()

    # Build a lookup of chunk text for grounding validation
    chunk_texts = {idx: c["text"].lower() for idx, c in enumerate(chunks)}

    for qa in qa_pairs:
        q = qa.get("question", "").strip()
        a = qa.get("answer", "").strip()
        eq = qa.get("evidence_quote", "").strip()
        ci = qa.get("chunk_index", 1)

        # Non-triviality checks
        if len(q) < 10:
            rejected += 1
            reasons["trivial_question"] += 1
            continue
        if len(a) < 20:
            rejected += 1
            reasons["trivial_answer"] += 1
            continue

        # Evidence grounding check
        if not eq:
            rejected += 1
            reasons["no_evidence"] += 1
            continue

        # Check if evidence_quote appears in the source chunk (substring or word overlap)
        source_text = chunk_texts.get(ci - 1, "")
        eq_lower = eq.lower()
        eq_words = set(eq_lower.split())
        source_words = set(source_text.split())
        overlap = len(eq_words & source_words) / max(len(eq_words), 1)

        if eq_lower not in source_text and overlap < 0.6:
            rejected += 1
            reasons["evidence_not_grounded"] += 1
            continue

        # Deduplication via content hash
        content_hash = hashlib.md5(q.lower().encode()).hexdigest()
        if content_hash in seen_hashes:
            rejected += 1
            reasons["duplicate"] += 1
            continue
        seen_hashes.add(content_hash)

        valid.append(qa)

    return valid, rejected, reasons


def evaluate_answer(question, gold_answer, slm_answer, context, model_name, api_key=None, base_url=None):
    """Constitutional AI evaluation: scores faithfulness, accuracy, completeness.
    Returns dict with faithfulness, accuracy, completeness, overall, critique."""
    client = OpenAI(
        api_key=api_key or "local-key",
        base_url=base_url or "http://127.0.0.1:8080/v1"
    )

    prompt = EVAL_PROMPT_TEMPLATE.format(
        question=question,
        gold_answer=gold_answer,
        slm_answer=slm_answer,
        context=context[:3000]  # Truncate context to fit token budget
    )

    try:
        response = client.chat.completions.create(
            model=model_name,
            messages=[
                {"role": "system", "content": "You are a strict but fair AI evaluator. You always output valid JSON."},
                {"role": "user", "content": prompt}
            ],
            temperature=0.1,
            response_format={"type": "json_object"} if "gpt" in model_name.lower() else None
        )

        raw = response.choices[0].message.content.strip()
        raw = re.sub(r"^```json\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
        parsed = json.loads(raw)

        return {
            "faithfulness": int(parsed.get("faithfulness", 0)),
            "accuracy": int(parsed.get("accuracy", 0)),
            "completeness": int(parsed.get("completeness", 0)),
            "overall": int(parsed.get("overall", 0)),
            "critique": parsed.get("critique", ""),
        }
    except Exception as e:
        print(f"[RLAIF] Evaluation failed, using fallback heuristic: {e}")
        # Fallback: simple word-overlap heuristic
        gold_words = set(gold_answer.lower().split())
        slm_words = set(slm_answer.lower().split())
        overlap = len(gold_words & slm_words) / max(len(gold_words), 1) if gold_words else 0
        score = int(overlap * 100)
        return {
            "faithfulness": score,
            "accuracy": score,
            "completeness": min(100, int(score * 1.1)),
            "overall": score,
            "critique": "Fallback heuristic used (LLM eval failed). Word-overlap based scoring."
        }


def generate_synthetic_qa(chunks, model_name, api_key=None, base_url=None):
    """Generates synthetic Q&As for each text chunk using the LLM model.

    DEPRECATED: Use generate_taxonomy_qa() for taxonomy-balanced generation
    with evidence_quote validation. This function is kept for backward compatibility."""
    client = OpenAI(
        api_key=api_key or "local-key",
        base_url=base_url or "http://127.0.0.1:8080/v1"
    )
    
    qa_pairs = []
    
    for idx, chunk in enumerate(chunks):
        text_content = chunk["text"]
        pages = chunk["pages"]
        
        prompt = f"""You are an expert Q&A auditor testing a customer service agent's knowledge.
Below is a text snippet from a company document. Generate exactly 5 high-quality, realistic user questions and their correct detailed answers based strictly on this text.

TEXT SNIPPET:
=================================
{text_content}
=================================

CRITICAL INSTRUCTIONS:
1. Every question must be fully answerable using ONLY the provided text snippet. Do not make up outside facts.
2. Generate diverse questions (e.g. direct questions, user scenario questions, and edge-case questions).
3. You MUST output ONLY a valid JSON array of objects, with no surrounding markdown blocks (like ```json), introduction, or conversational filler. Each object must have "question" and "answer" keys.

OUTPUT FORMAT SCHEMA:
[
  {{
    "question": "Realistic question here?",
    "answer": "Detailed correct answer based strictly on the text."
  }}
]"""

        try:
            response = client.chat.completions.create(
                model=model_name,
                messages=[
                    {"role": "system", "content": "You are a precise JSON generator that extracts Q&As from text."},
                    {"role": "user", "content": prompt}
                ],
                temperature=0.3,
                response_format={"type": "json_object"} if "gpt" in model_name else None
            )
            
            raw_content = response.choices[0].message.content.strip()
            # Sanitize markdown formatting if LLM ignores instruction
            raw_content = re.sub(r"^```json\s*", "", raw_content)
            raw_content = re.sub(r"\s*```$", "", raw_content)
            
            parsed_json = json.loads(raw_content)
            # Handle if the model returned wrapper keys
            if isinstance(parsed_json, dict):
                for key in ["qa", "pairs", "questions", "qas", "data"]:
                    if key in parsed_json and isinstance(parsed_json[key], list):
                        parsed_json = parsed_json[key]
                        break
            
            if isinstance(parsed_json, list):
                for item in parsed_json:
                    q = item.get("question")
                    a = item.get("answer")
                    if q and a:
                        qa_pairs.append({
                            "question": q,
                            "answer": a,
                            "pages": ", ".join(map(str, pages)),
                            "chunk_index": idx + 1
                        })
        except Exception as e:
            print(f"[RLAIF] Warning: Failed to generate Q&A for chunk {idx+1}: {e}")
            
    return qa_pairs
