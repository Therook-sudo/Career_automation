FROM nginx:alpine

COPY index.html /usr/share/nginx/html/index.html
COPY docker-entrypoint.sh /docker-entrypoint.d/40-generate-dashboard-config.sh
RUN chmod +x /docker-entrypoint.d/40-generate-dashboard-config.sh

EXPOSE 80
