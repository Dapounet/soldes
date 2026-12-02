FROM python:3.13-alpine
RUN adduser -D -u 1000 soldes && mkdir /data /config && chown soldes /data
COPY app/soldes.py /app/soldes.py
USER soldes
ENV PYTHONUNBUFFERED=1 TZ=America/Toronto
EXPOSE 8080
VOLUME /data
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["python", "/app/soldes.py"]
CMD ["serve"]
