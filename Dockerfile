FROM python:3.12-slim

ARG USE_CN_MIRROR=false

WORKDIR /app

# Switch apt mirrors only when USE_CN_MIRROR=true (for local builds in China)
RUN if [ "$USE_CN_MIRROR" = "true" ]; then \
        sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null || true; \
    fi

COPY requirements.txt .
RUN if [ "$USE_CN_MIRROR" = "true" ]; then \
        pip install --no-cache-dir -i https://mirrors.aliyun.com/pypi/simple/ --trusted-host mirrors.aliyun.com -r requirements.txt; \
    else \
        pip install --no-cache-dir -r requirements.txt; \
    fi

RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 ffmpeg \
    && if [ "$USE_CN_MIRROR" = "true" ]; then \
        PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright/ playwright install-deps chromium \
        && PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright/ playwright install chromium; \
    else \
        playwright install-deps chromium \
        && playwright install chromium; \
    fi \
    && rm -rf /var/lib/apt/lists/*

COPY app ./app
COPY static ./static
COPY run.py .

ENV APP_HOST=0.0.0.0
ENV APP_PORT=8000

EXPOSE 8000

CMD ["python", "run.py"]
