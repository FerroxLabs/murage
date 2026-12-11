# q1026-idledoor wake witness image (tag q1026-idledoor-keyring:r5): the Electron test image plus a real Secret Service.
FROM mcr.microsoft.com/playwright:v1.59.1-noble
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    gnome-keyring libsecret-1-0 libsecret-tools dbus dbus-x11 xvfb xauth unzip \
 && rm -rf /var/lib/apt/lists/*
