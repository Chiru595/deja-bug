FROM python:3.14-bookworm
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends libldap2-dev libsasl2-dev libssl-dev git \
    && pip install -q uv && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY pyproject.toml uv.lock README.md ./
RUN uv sync --group dev --no-install-project --frozen
COPY . .
RUN uv sync --group dev --frozen
