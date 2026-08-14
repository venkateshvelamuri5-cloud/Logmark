# Use NVIDIA CUDA base image for GPU acceleration
FROM nvidia/cuda:12.2.0-base-ubuntu22.04

# Set working directory
WORKDIR /app

# Install system dependencies
RUN apt-get update && apt-get install -y \
    curl \
    git \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# Download pre-built llama-server or compile it
# For ease of setup, we download the official statically compiled llama.cpp release
RUN curl -L -o llama.tar.gz https://github.com/ggerganov/llama.cpp/releases/download/b1800/llama-b1800-bin-ubuntu-x64.tar.gz \
    && tar -xzf llama.tar.gz \
    && cp bin/llama-server /usr/local/bin/llama-server \
    && rm -rf llama.tar.gz bin

# Create directory to store offline GGUF models
RUN mkdir -p /app/models

# Download/Copy GGUF model (e.g. Llama-3-8B 4-bit quant)
# Note: You can replace this URL with your custom model download link or copy a local model
RUN curl -L -o /app/models/model.gguf https://huggingface.co/lmstudio-community/Meta-Llama-3-8B-Instruct-GGUF/resolve/main/Meta-Llama-3-8B-Instruct-Q4_K_M.gguf

# Expose server port
EXPOSE 8080

# Run llama-server with GPU support and optimized token context
ENTRYPOINT ["llama-server"]
CMD ["--model", "/app/models/model.gguf", "--host", "0.0.0.0", "--port", "8080", "--ctx-size", "4096", "--n-gpu-layers", "99"]
