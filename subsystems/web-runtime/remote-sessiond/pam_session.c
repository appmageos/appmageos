#define _GNU_SOURCE

#include <security/pam_appl.h>
#include <errno.h>
#include <grp.h>
#include <pwd.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

struct credentials {
    const char *username;
    char *password;
};

static int conversation(int count, const struct pam_message **messages,
                        struct pam_response **responses, void *data) {
    struct credentials *credentials = data;
    struct pam_response *result = calloc((size_t) count, sizeof(*result));
    if (!result) return PAM_BUF_ERR;

    for (int index = 0; index < count; index++) {
        const char *answer = "";
        switch (messages[index]->msg_style) {
        case PAM_PROMPT_ECHO_OFF:
            answer = credentials->password;
            break;
        case PAM_PROMPT_ECHO_ON:
            answer = credentials->username;
            break;
        case PAM_ERROR_MSG:
        case PAM_TEXT_INFO:
            continue;
        default:
            goto failure;
        }
        result[index].resp = strdup(answer ? answer : "");
        if (!result[index].resp) goto failure;
    }
    *responses = result;
    return PAM_SUCCESS;

failure:
    for (int index = 0; index < count; index++) free(result[index].resp);
    free(result);
    return PAM_CONV_ERR;
}

static void fail(pam_handle_t *handle, int status, const char *stage) {
    const char *detail = handle ? pam_strerror(handle, status) : "PAM initialization failed";
    dprintf(STDOUT_FILENO, "ERROR %s %s\n", stage, detail);
    fflush(stdout);
}

static int putenv_pair(pam_handle_t *handle, const char *name, const char *value) {
    char *entry = NULL;
    if (asprintf(&entry, "%s=%s", name, value) < 0) return PAM_BUF_ERR;
    int status = pam_putenv(handle, entry);
    explicit_bzero(entry, strlen(entry));
    free(entry);
    return status;
}

static void configure_renderer(void) {
    char render_node[64];
    for (int index = 128; index < 192; index++) {
        snprintf(render_node, sizeof(render_node), "/dev/dri/renderD%d", index);
        if (access(render_node, R_OK | W_OK) == 0) {
            setenv("WLR_RENDER_DRM_DEVICE", render_node, 1);
            unsetenv("WLR_RENDERER");
            return;
        }
    }
}

static void apply_environment(pam_handle_t *handle, const struct passwd *user,
                              const char *width, const char *height) {
    char uid[32];
    snprintf(uid, sizeof(uid), "%u", user->pw_uid);
    char runtime[64];
    snprintf(runtime, sizeof(runtime), "/run/user/%s", uid);

    char **pam_environment = pam_getenvlist(handle);
    if (pam_environment) {
        for (char **entry = pam_environment; *entry; entry++) {
            char *separator = strchr(*entry, '=');
            if (separator) {
                *separator = '\0';
                setenv(*entry, separator + 1, 1);
            }
            free(*entry);
        }
        free(pam_environment);
    }
    const char *current_home = getenv("HOME");
    if (!current_home || strcmp(current_home, "/") == 0 || strlen(current_home) == 0) {
        if (user->pw_dir && strcmp(user->pw_dir, "/") != 0 && strlen(user->pw_dir) > 0) {
            setenv("HOME", user->pw_dir, 1);
        } else {
            char fallback_home[128];
            snprintf(fallback_home, sizeof(fallback_home), "/home/%s", user->pw_name);
            setenv("HOME", fallback_home, 1);
        }
    }
    setenv("USER", user->pw_name, 1);
    setenv("LOGNAME", user->pw_name, 1);
    setenv("SHELL", (user->pw_shell && strcmp(user->pw_shell, "/usr/bin/systemd-home-fallback-shell") != 0) ? user->pw_shell : "/bin/bash", 1);
    setenv("XDG_RUNTIME_DIR", runtime, 1);
    char bus[96];
    snprintf(bus, sizeof(bus), "unix:path=%s/bus", runtime);
    setenv("DBUS_SESSION_BUS_ADDRESS", bus, 1);
    setenv("XDG_SESSION_TYPE", "wayland", 1);
    setenv("XDG_CURRENT_DESKTOP", "AppMageOS", 1);
    setenv("XDG_SESSION_DESKTOP", "AppMageOS", 1);
    setenv("WLR_BACKENDS", "headless", 1);
    configure_renderer();
    setenv("WLR_HEADLESS_OUTPUTS", "1", 1);
    setenv("WLR_HEADLESS_OUTPUT_WIDTH", width, 1);
    setenv("WLR_HEADLESS_OUTPUT_HEIGHT", height, 1);
}

int main(int argc, char **argv) {
    if (argc != 5) {
        fprintf(stderr, "usage: appmage-remote-pam-session USER SESSION_ID WIDTH HEIGHT\n");
        return 64;
    }

    const char *username = argv[1];
    const char *session_id = argv[2];
    char *password = NULL;
    size_t capacity = 0;
    ssize_t length = getline(&password, &capacity, stdin);
    if (length <= 0 || length > 16384) {
        free(password);
        dprintf(STDOUT_FILENO, "ERROR input Invalid credential payload\n");
        return 65;
    }
    while (length > 0 && (password[length - 1] == '\n' || password[length - 1] == '\r')) {
        password[--length] = '\0';
    }

    struct credentials credentials = { username, password };
    struct pam_conv conv = { conversation, &credentials };
    pam_handle_t *handle = NULL;
    int status = pam_start("appmage-remote", username, &conv, &handle);
    if (status != PAM_SUCCESS) {
        fail(handle, status, "start");
        goto finish;
    }

    char tty[160];
    snprintf(tty, sizeof(tty), "appmage-remote/%s", session_id);
    pam_set_item(handle, PAM_TTY, tty);
    /* A remote host marks the logind session remote (polkit treats it as such). It must be a
     * numeric address: libpam's audit records resolve a host name, and "osportal" cost a 4 s
     * DNS timeout per record, 16 s per sign-in (2026-12-04). The peer's own address is not
     * known here; 0.0.0.0 says "remote, address not recorded". */
    pam_set_item(handle, PAM_RHOST, "0.0.0.0");
    putenv_pair(handle, "XDG_SESSION_TYPE", "wayland");
    putenv_pair(handle, "XDG_SESSION_DESKTOP", "AppMageOS");
    putenv_pair(handle, "XDG_SESSION_CLASS", "user");
    putenv_pair(handle, "APPMAGE_REMOTE_SESSION_ID", session_id);

    status = pam_authenticate(handle, 0);
    if (status != PAM_SUCCESS) { fail(handle, status, "authenticate"); goto finish; }
    status = pam_acct_mgmt(handle, 0);
    if (status != PAM_SUCCESS) { fail(handle, status, "account"); goto finish; }
    status = pam_setcred(handle, PAM_ESTABLISH_CRED);
    if (status != PAM_SUCCESS) { fail(handle, status, "credentials"); goto finish; }
    dprintf(STDOUT_FILENO, "VERIFIED\n");
    fflush(stdout);
    status = pam_open_session(handle, 0);
    if (status != PAM_SUCCESS) { fail(handle, status, "session"); goto revoke; }

    struct passwd *user = getpwnam(username);
    if (!user || user->pw_uid < 1000) {
        dprintf(STDOUT_FILENO, "ERROR account Remote login requires a regular user\n");
        status = PAM_USER_UNKNOWN;
        goto close_session;
    }

    pid_t child = fork();
    if (child < 0) {
        dprintf(STDOUT_FILENO, "ERROR fork %s\n", strerror(errno));
        status = PAM_SYSTEM_ERR;
        goto close_session;
    }
    if (child == 0) {
        apply_environment(handle, user, argv[3], argv[4]);
        const char *home = getenv("HOME");
        const char *target_dir = (home && strcmp(home, "/") != 0) ? home : (user->pw_dir ? user->pw_dir : "/");
        if (initgroups(user->pw_name, user->pw_gid) != 0 ||
            setgid(user->pw_gid) != 0 || setuid(user->pw_uid) != 0) {
            _exit(126);
        }
        if (chdir(target_dir) != 0 && chdir("/") != 0) {
            _exit(126);
        }
        execl("/usr/local/bin/appmage-start-session", "appmage-start-session", NULL);
        _exit(127);
    }

    explicit_bzero(password, capacity);
    dprintf(STDOUT_FILENO, "OK %u %u %d\n", user->pw_uid, user->pw_gid, child);
    fflush(stdout);
    int child_status = 0;
    while (waitpid(child, &child_status, 0) < 0 && errno == EINTR) {}

close_session:
    pam_close_session(handle, 0);
revoke:
    pam_setcred(handle, PAM_DELETE_CRED);
finish:
    if (password) {
        explicit_bzero(password, capacity);
        free(password);
    }
    if (handle) pam_end(handle, status);
    return status == PAM_SUCCESS ? 0 : 1;
}
