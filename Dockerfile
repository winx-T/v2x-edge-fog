
# ---------------------------------------------------------------------------
# V2X Edge/Fog/Cloud — Complete application image
# ---------------------------------------------------------------------------
FROM python:3.12-slim

# System dependencies for SUMO, FOX and graphical libraries in headless mode
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libgl1 \
        libx11-6 \
        libxext6 \
        libxrender1 \
        libxcursor1 \
        libxrandr2 \
        libxfixes3 \
        libfontconfig1 \
        libfreetype6 \
        libexpat1 \
        libatomic1 \
        libstdc++6 \
        libgcc-s1 \
        zlib1g \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 1. Python dependencies
COPY requirements.txt .
COPY vendor/ vendor/

RUN pip install --no-cache-dir \
    -r requirements.txt \
    vendor/yafs-3.1.0-py3-none-any.whl

# 2. Source code, configuration, scenarios and results
COPY src/ src/
COPY config/ config/
COPY scenarios/ scenarios/
COPY results/ results/
COPY results_accident/ results_accident/

# 3. Experiments, analysis, tests and documentation
COPY experiments/ experiments/
COPY analysis/ analysis/
COPY tests/ tests/
COPY docs/ docs/
COPY pyproject.toml ./

# 4. Pre-built Next.js dashboard
COPY v2x-dashboard/out/ v2x-dashboard/out/

# 5. Project documentation
COPY README.md CHANGES.md ./

ENV PYTHONPATH=/app/src \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:3000/api/health', timeout=3)" || exit 1

CMD ["python", "-m", "api", "--host", "0.0.0.0", "--port", "3000"]
