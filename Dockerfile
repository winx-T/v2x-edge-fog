
# ---------------------------------------------------------------------------
# V2X Edge/Fog/Cloud — Complete Docker Image
#
# Includes:
#   - FastAPI backend
#   - Pre-built Next.js dashboard
#   - SUMO simulation dependencies
#   - V2X scenarios and configurations
#   - Experiment results and analysis
#   - Tests and documentation
#
# Build:
#   docker build -t v2x-edge-fog .
#
# Run:
#   docker run --rm -p 3000:3000 v2x-edge-fog
#
# Compose:
#   docker compose up --build
# ---------------------------------------------------------------------------

FROM python:3.12-slim

# ---------------------------------------------------------------------------
# 1. SYSTEM DEPENDENCIES
# ---------------------------------------------------------------------------
# Libraries required by SUMO, its Python bindings, graphics dependencies,
# and native scientific Python packages in headless mode.
#
# libxft6 intentionally omitted because it cannot be resolved in the
# current Debian Trixie repositories.
# ---------------------------------------------------------------------------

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

# ---------------------------------------------------------------------------
# 2. APPLICATION WORKING DIRECTORY
# ---------------------------------------------------------------------------

WORKDIR /app

# ---------------------------------------------------------------------------
# 3. PYTHON DEPENDENCIES
# ---------------------------------------------------------------------------
# Copy requirements and vendored YaFS wheel separately to improve caching.

COPY requirements.txt .
COPY vendor/ vendor/

RUN pip install --no-cache-dir \
    -r requirements.txt \
    vendor/yafs-3.1.0-py3-none-any.whl

# ---------------------------------------------------------------------------
# 4. APPLICATION SOURCE CODE
# ---------------------------------------------------------------------------

COPY src/ src/

# ---------------------------------------------------------------------------
# 5. CONFIGURATION AND SIMULATION SCENARIOS
# ---------------------------------------------------------------------------

COPY config/ config/
COPY scenarios/ scenarios/

# ---------------------------------------------------------------------------
# 6. EXPERIMENT RESULTS
# ---------------------------------------------------------------------------

COPY results/ results/
COPY results_accident/ results_accident/

# ---------------------------------------------------------------------------
# 7. EXPERIMENTS, ANALYSIS AND TESTS
# ---------------------------------------------------------------------------

COPY experiments/ experiments/
COPY analysis/ analysis/
COPY tests/ tests/

# ---------------------------------------------------------------------------
# 8. PROJECT DOCUMENTATION AND CONFIGURATION
# ---------------------------------------------------------------------------

COPY docs/ docs/
COPY pyproject.toml ./

# ---------------------------------------------------------------------------
# 9. PRE-BUILT NEXT.JS DASHBOARD
# ---------------------------------------------------------------------------
# Static export served by the FastAPI application.
# No Node.js installation or npm build is required.

COPY v2x-dashboard/out/ v2x-dashboard/out/

# ---------------------------------------------------------------------------
# 10. README AND CHANGELOG
# ---------------------------------------------------------------------------

COPY README.md CHANGES.md ./

# ---------------------------------------------------------------------------
# 11. PYTHON ENVIRONMENT VARIABLES
# ---------------------------------------------------------------------------

ENV PYTHONPATH=/app/src \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# ---------------------------------------------------------------------------
# 12. NETWORK PORT
# ---------------------------------------------------------------------------

EXPOSE 3000

# ---------------------------------------------------------------------------
# 13. HEALTH CHECK
# ---------------------------------------------------------------------------
# Verify that the FastAPI health endpoint responds correctly.

HEALTHCHECK \
    --interval=30s \
    --timeout=5s \
    --start-period=10s \
    --retries=3 \
    CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:3000/api/health', timeout=3)" || exit 1

# ---------------------------------------------------------------------------
# 14. APPLICATION ENTRY POINT
# ---------------------------------------------------------------------------

CMD ["python", "-m", "api", "--host", "0.0.0.0", "--port", "3000"]

# ---------------------------------------------------------------------------
# END OF DOCKERFILE
# ---------------------------------------------------------------------------