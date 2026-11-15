FROM python:3.12-slim
# curl: the V2EX channel; nodejs: yt-dlp's JavaScript runtime for YouTube challenges.
RUN apt-get update && apt-get install -y --no-install-recommends curl nodejs && rm -rf /var/lib/apt/lists/*
# Pinned to a reviewed commit; the PyPI name "agent-reach" belongs to another project.
RUN pip install --no-cache-dir https://github.com/Panniantong/agent-reach/archive/c70ae6da5d39bc90e09ad2ae0575ccc89f31e284.tar.gz
COPY server.py /server.py
CMD ["python", "-u", "/server.py"]
