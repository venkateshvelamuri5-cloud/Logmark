import os
import re
import uuid
import shutil
from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from services.rlaif import (
    extract_text_from_any_file, chunk_text, generate_synthetic_qa,
    generate_taxonomy_qa, validate_qa_pairs, evaluate_answer
)
import pandas as pd

app = FastAPI(title="Logmark Backend API", version="1.0.0")

# SECURITY: restrict CORS to the local Electron app origins only
ALLOWED_ORIGINS = [
    "http://127.0.0.1:49152",
    "http://localhost:49152",
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)

TEMP_DIR = os.path.join(os.path.dirname(__file__), "temp")
os.makedirs(TEMP_DIR, exist_ok=True)

SUPPORTED_EXTENSIONS = [".pdf", ".docx", ".xlsx", ".xls", ".csv", ".txt", ".md", ".json"]


def _safe_upload_path(filename: str) -> str:
    """Sanitize an uploaded filename: strip directory components and unsafe
    characters, cap length, and prefix a unique id to avoid collisions."""
    base = os.path.basename(filename or "")
    base = re.sub(r"[^A-Za-z0-9._-]", "_", base)[:120] or "upload"
    return os.path.join(TEMP_DIR, f"{uuid.uuid4().hex}_{base}")

@app.get("/api/health")
async def health_check():
    return {"status": "healthy"}

@app.post("/api/generate-qa")
async def generate_qa(
    file: UploadFile = File(...),
    model_name: str = Form("llama3"),
    api_key: str = Form(None),
    api_url: str = Form(None)
):
    """Processes uploaded document and generates a synthetic Q&A dataset."""
    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise HTTPException(
            status_code=400, 
            detail=f"Unsupported file format. Supported types: {', '.join(SUPPORTED_EXTENSIONS)}"
        )
    
    file_path = _safe_upload_path(file.filename)
    try:
        with open(file_path, "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)
            
        # 1. Parse and Chunk
        pages_content = extract_text_from_any_file(file_path)
        chunks = chunk_text(pages_content)
        
        if not chunks:
            raise HTTPException(status_code=400, detail="Failed to extract any text chunks from the document.")
            
        # 2. Run LLM Generator Loop
        qa_pairs = generate_synthetic_qa(chunks, model_name, api_key, api_url)
        return {"success": True, "count": len(qa_pairs), "data": qa_pairs}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Generation failed: {str(e)}")
    finally:
        if os.path.exists(file_path):
            os.remove(file_path)

@app.post("/api/download-qa-excel")
async def download_qa_excel(
    file: UploadFile = File(...),
    model_name: str = Form("llama3"),
    api_key: str = Form(None),
    api_url: str = Form(None)
):
    """Processes document, generates Q&As, and returns a compiled Excel spreadsheet file."""
    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise HTTPException(
            status_code=400, 
            detail=f"Unsupported file format. Supported types: {', '.join(SUPPORTED_EXTENSIONS)}"
        )
        
    file_path = _safe_upload_path(file.filename)
    try:
        with open(file_path, "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)
            
        pages_content = extract_text_from_any_file(file_path)
        chunks = chunk_text(pages_content)
        
        if not chunks:
            raise HTTPException(status_code=400, detail="Failed to extract text chunks.")
            
        qa_pairs = generate_synthetic_qa(chunks, model_name, api_key, api_url)
        
        if not qa_pairs:
            raise HTTPException(status_code=400, detail="No Q&A pairs could be generated from this document.")
            
        # Compile to Excel
        df = pd.DataFrame(qa_pairs)
        # Reorder columns for presentation
        df = df[["chunk_index", "pages", "question", "answer"]]
        df.columns = ["Chunk ID", "Source Page(s)", "Gold Standard Question", "Ground Truth Answer"]
        
        safe_base = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(file.filename or ""))[:120] or "upload"
        output_filename = f"gold_standard_{os.path.splitext(safe_base)[0]}.xlsx"
        output_path = os.path.join(TEMP_DIR, output_filename)
        df.to_excel(output_path, index=False)
        
        return FileResponse(
            output_path,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            filename=output_filename
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to generate Excel download: {str(e)}")
    finally:
        if os.path.exists(file_path):
            os.remove(file_path)

@app.post("/api/generate-eval-dataset")
async def generate_eval_dataset(
    file: UploadFile = File(...),
    model_name: str = Form("llama3"),
    api_key: str = Form(None),
    api_url: str = Form(None)
):
    """Uploads a document, generates taxonomy-balanced validated Q&A pairs
    for Constitutional AI evaluation. Returns validated pairs with by-type counts."""
    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file format. Supported types: {', '.join(SUPPORTED_EXTENSIONS)}"
        )

    file_path = _safe_upload_path(file.filename)
    try:
        with open(file_path, "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)

        # 1. Extract and chunk
        pages_content = extract_text_from_any_file(file_path)
        chunks = chunk_text(pages_content)
        if not chunks:
            raise HTTPException(status_code=400, detail="Failed to extract text chunks from document.")

        # 2. Generate taxonomy-balanced Q&A
        raw_qa = generate_taxonomy_qa(chunks, model_name, api_key, api_url)

        # 3. Validate (grounding, non-triviality, dedup)
        valid_qa, rejected, reasons = validate_qa_pairs(raw_qa, chunks)

        # 4. Count by type
        by_type = {}
        for qa in valid_qa:
            t = qa.get("question_type", "factual")
            by_type[t] = by_type.get(t, 0) + 1

        return {
            "success": True,
            "total_generated": len(raw_qa),
            "total_valid": len(valid_qa),
            "rejected": rejected,
            "rejection_reasons": reasons,
            "by_type": by_type,
            "chunks_count": len(chunks),
            "data": valid_qa,
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Eval dataset generation failed: {str(e)}")
    finally:
        if os.path.exists(file_path):
            os.remove(file_path)


@app.post("/api/evaluate-answer")
async def evaluate_answer_endpoint(request: dict = None):
    """Constitutional AI evaluation endpoint.
    Accepts question, gold_answer, slm_answer, context, model_name.
    Returns faithfulness, accuracy, completeness, overall, critique."""
    try:
        body = request or {}
        question = body.get("question", "")
        gold_answer = body.get("gold_answer", "")
        slm_answer = body.get("slm_answer", "")
        context = body.get("context", "")
        model_name = body.get("model_name", "llama3")
        api_key = body.get("api_key")
        api_url = body.get("api_url")

        if not question or not slm_answer:
            raise HTTPException(status_code=400, detail="question and slm_answer are required.")

        result = evaluate_answer(
            question, gold_answer, slm_answer, context,
            model_name, api_key, api_url
        )
        return {"success": True, **result}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Evaluation failed: {str(e)}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=49150)
