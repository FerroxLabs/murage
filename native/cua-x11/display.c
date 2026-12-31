// The driver reads its X11 endpoint through getenv. Keep the actual environment
// intact for apps it launches so their windows survive driver shutdown.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static char *display, *authority;
static char *(*lookup)(const char *);
// Linux x64 package floor predates glibc 2.34.
__asm__(".symver dlsym,dlsym@GLIBC_2.2.5");

__attribute__((constructor)) static void setup(void) {
    unsetenv("LD_PRELOAD");
    close(3);
    display = getenv("MURAGE_X11_DISPLAY");
    authority = getenv("MURAGE_X11_AUTHORITY");
    unsetenv("MURAGE_X11_DISPLAY");
    unsetenv("MURAGE_X11_AUTHORITY");
}

char *getenv(const char *name) {
    if (display && strcmp(name, "DISPLAY") == 0) return display;
    if (authority && strcmp(name, "XAUTHORITY") == 0) return authority;
    if (!lookup) lookup = dlsym(RTLD_NEXT, "getenv");
    return lookup(name);
}
