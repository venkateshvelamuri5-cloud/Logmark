#!/bin/bash

# Configuration Variables
PROJECT_ID="YOUR_GCP_PROJECT_ID"
REGION="us-central1"
SERVICE_NAME="logmark-private-inference"
IMAGE_NAME="gcr.io/$PROJECT_ID/$SERVICE_NAME:latest"

echo "=========================================================="
echo " Starting Logmark Enterprise Private Inference Deployment "
echo "=========================================================="

# Ensure gcloud is authenticated
if ! command -v gcloud &> /dev/null; then
    echo "Error: Google Cloud SDK (gcloud) is not installed."
    exit 1
fi

# Set active project
gcloud config set project "$PROJECT_ID"

# Enable required Google APIs
echo "Enabling Cloud Run and Container Registry APIs..."
gcloud services enable run.googleapis.com containerregistry.googleapis.com compute.googleapis.com

# Build the Docker image locally and push to Google Container Registry (GCR)
echo "Building Docker image: $IMAGE_NAME..."
docker build -t "$IMAGE_NAME" .

echo "Pushing image to GCR..."
docker push "$IMAGE_NAME"

# Deploy to Google Cloud Run with GPU enabled and Scale-to-Zero configured
echo "Deploying to Google Cloud Run (Serverless GPU)..."
gcloud beta run deploy "$SERVICE_NAME" \
    --image "$IMAGE_NAME" \
    --region "$REGION" \
    --platform managed \
    --allow-unauthenticated \
    --min-instances 0 \
    --max-instances 2 \
    --cpu 4 \
    --memory 16Gi \
    --gpu 1 \
    --gpu-type nvidia-l4

echo "=========================================================="
echo " Deployment Complete! "
echo " Private Model Server URL: $(gcloud run services describe $SERVICE_NAME --region $REGION --format='value(status.url)')"
echo "=========================================================="
