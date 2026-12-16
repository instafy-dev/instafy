# Optional operator process. This image is separate from every agent and proxy.
FROM python:3.12-slim@sha256:a0f57064cbdcd6285fa45f51237ab0b35ea8ebaed06a1f5973e89e19dfb86704
RUN mkdir /store && chown 65532:65532 /store
COPY cache.py /app/cache.py
USER 65532:65532
ENTRYPOINT ["python3", "-I", "-B", "/app/cache.py", "/config/catalog.json"]
