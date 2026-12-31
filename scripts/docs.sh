#!/usr/bin/env bash
set -e

CONTAINER_NAME="appmage-docs"

echo "Starting Silverbullet documentation server..."

if [ "$(docker ps -aq -f name=^/${CONTAINER_NAME}$)" ]; then
    echo "Stopping and removing existing container..."
    docker stop ${CONTAINER_NAME} >/dev/null
    docker rm ${CONTAINER_NAME} >/dev/null
fi

echo "Creating and starting new container..."
docker run -d \
    --name ${CONTAINER_NAME} \
    -p 127.0.0.1:3000:3000 \
    -v "$(pwd):/space" \
    docker.io/zefhemel/silverbullet@sha256:c6604f0daef79a842bbee366abb843f88723c4b0504549078da56778a9d854b4

echo "Opening docs in browser..."
if command -v xdg-open >/dev/null; then
    xdg-open http://localhost:3000
elif command -v open >/dev/null; then
    open http://localhost:3000
else
    echo "Please open http://localhost:3000 in your browser"
fi
