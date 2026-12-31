# Training image for the "Hey AppMage" wake word (see README.md). Every input is pinned.
FROM docker.io/library/python@sha256:239247b4474bd06f64928957080b8b3f0e6b889288c1d1c9cbe77ad489628254
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates espeak-ng libsndfile1 && rm -rf /var/lib/apt/lists/*
COPY requirements.lock requirements-eval.lock requirements-curves.lock /tmp/
# verified-by: pip itself, --require-hashes with the SHA-256 of every package in requirements.lock
RUN pip install --no-cache-dir --require-hashes --extra-index-url https://download.pytorch.org/whl/cpu -r /tmp/requirements.lock
RUN set -eu; mkdir -p /opt/mww /opt/psg; \
    curl -fsSL https://github.com/OHF-Voice/micro-wake-word/archive/4665173cd35f1cff9a61e06fc427f124766c488e.tar.gz -o /tmp/mww.tar.gz; \
    echo "726c3dbf80bd7f5f0b76d05c80bbd91a31740c5fd3df2f25a15dd157781c6402  /tmp/mww.tar.gz" | sha256sum -c; \
    curl -fsSL https://github.com/rhasspy/piper-sample-generator/archive/2971426a55072f7d22fec416ca7800df8bd23207.tar.gz -o /tmp/psg.tar.gz; \
    echo "ad1f89e3f8c7c5a1ce3395fbe234e1f8673842ebb968e92a22fa861ce13561a6  /tmp/psg.tar.gz" | sha256sum -c; \
    tar xzf /tmp/mww.tar.gz -C /opt/mww --strip-components=1; tar xzf /tmp/psg.tar.gz -C /opt/psg --strip-components=1; rm /tmp/*.tar.gz
# The held-out voice family of the evaluation (Kokoro) runs on this.
# verified-by: pip itself, --require-hashes with requirements-eval.lock
RUN pip install --no-cache-dir --no-deps --require-hashes -r /tmp/requirements-eval.lock
# The trainer writes its curves with tf.summary, which TensorFlow no longer brings along.
# verified-by: pip itself, --require-hashes with requirements-curves.lock
RUN pip install --no-cache-dir --no-deps --require-hashes -r /tmp/requirements-curves.lock
ENV PYTHONPATH=/opt/mww:/opt/psg PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
