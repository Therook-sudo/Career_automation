# Vendor the Supabase browser client at an exact version instead of loading
# a floating "@2" tag from a public CDN at runtime. npm verifies the package
# integrity against the registry; bump the version here deliberately.
FROM node:22-alpine AS vendor
ARG SUPABASE_JS_VERSION=2.112.3
WORKDIR /vendor
RUN npm install --no-save --no-audit --no-fund @supabase/supabase-js@${SUPABASE_JS_VERSION}

FROM nginx:alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html app.js /usr/share/nginx/html/
COPY --from=vendor /vendor/node_modules/@supabase/supabase-js/dist/umd/supabase.js /usr/share/nginx/html/vendor/supabase.js
COPY docker-entrypoint.sh /docker-entrypoint.d/40-generate-dashboard-config.sh
RUN chmod +x /docker-entrypoint.d/40-generate-dashboard-config.sh

EXPOSE 80
