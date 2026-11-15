FROM python:3.12-slim
RUN pip install --no-cache-dir trafilatura==2.0.0
COPY server.py /server.py
CMD ["python", "-u", "/server.py"]
