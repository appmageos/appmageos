/* Preloaded into the test compositor only: once the file in FAKE_RESET_FILE exists, the graphics library reports a lost
 * context, so wlroots runs its own path for it. Nothing of this ships. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
typedef void (*proc)(void);
static unsigned int reset_status(void) { const char *f = getenv("FAKE_RESET_FILE"); return f && access(f, F_OK) == 0 ? 0x8255 /* GL_UNKNOWN_CONTEXT_RESET */ : 0; }
proc eglGetProcAddress(const char *name) {
  static proc (*real)(const char *);
  if (!real) real = (proc (*)(const char *)) dlsym(RTLD_NEXT, "eglGetProcAddress");
  return strncmp(name, "glGetGraphicsResetStatus", 24) == 0 ? (proc) reset_status : real(name);
}
