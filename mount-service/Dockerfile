FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends cifs-utils nfs-common util-linux \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server.py .
ENV PYTHONUNBUFFERED=1
CMD ["python", "server.py"]
