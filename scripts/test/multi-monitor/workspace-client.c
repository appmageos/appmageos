// What another program sees of the workspaces (ext-workspace-v1). Prints one line per group: its number of monitors,
// then each workspace's name, with * after the active one. With a group and a name it asks to switch there first.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wayland-client.h>
#include "ext-workspace.h"

struct group { struct ext_workspace_group_handle_v1 *handle; int outputs, gone; };
struct workspace { struct ext_workspace_handle_v1 *handle; struct group *group; char name[32]; unsigned state; int gone; };
static struct group groups[16];
static struct workspace workspaces[256];
static int group_count, workspace_count;
static struct ext_workspace_manager_v1 *manager;

static void output_enter(void *d, struct ext_workspace_group_handle_v1 *h, struct wl_output *o) { ((struct group *)d)->outputs++; }
static void output_leave(void *d, struct ext_workspace_group_handle_v1 *h, struct wl_output *o) { ((struct group *)d)->outputs--; }
static void capabilities(void *d, struct ext_workspace_group_handle_v1 *h, uint32_t c) {}
static void workspace_enter(void *d, struct ext_workspace_group_handle_v1 *h, struct ext_workspace_handle_v1 *w) { ((struct workspace *)wl_proxy_get_user_data((void *)w))->group = d; }
static void workspace_leave(void *d, struct ext_workspace_group_handle_v1 *h, struct ext_workspace_handle_v1 *w) { ((struct workspace *)wl_proxy_get_user_data((void *)w))->group = NULL; }
static void group_removed(void *d, struct ext_workspace_group_handle_v1 *h) { ((struct group *)d)->gone = 1; }
static const struct ext_workspace_group_handle_v1_listener on_group = {capabilities, output_enter, output_leave, workspace_enter, workspace_leave, group_removed};

static void id(void *d, struct ext_workspace_handle_v1 *w, const char *s) {}
static void name(void *d, struct ext_workspace_handle_v1 *w, const char *s) { snprintf(((struct workspace *)d)->name, 32, "%s", s); }
static void coordinates(void *d, struct ext_workspace_handle_v1 *w, struct wl_array *a) {}
static void state(void *d, struct ext_workspace_handle_v1 *w, uint32_t s) { ((struct workspace *)d)->state = s; }
static void can(void *d, struct ext_workspace_handle_v1 *w, uint32_t c) {}
static void removed(void *d, struct ext_workspace_handle_v1 *w) { ((struct workspace *)d)->gone = 1; }
static const struct ext_workspace_handle_v1_listener on_workspace = {id, name, coordinates, state, can, removed};

static void new_group(void *d, struct ext_workspace_manager_v1 *m, struct ext_workspace_group_handle_v1 *h) {
    ext_workspace_group_handle_v1_add_listener(h, &on_group, &groups[group_count]);
    groups[group_count++].handle = h;
}
static void new_workspace(void *d, struct ext_workspace_manager_v1 *m, struct ext_workspace_handle_v1 *w) {
    ext_workspace_handle_v1_add_listener(w, &on_workspace, &workspaces[workspace_count]);
    workspaces[workspace_count++].handle = w;
}
static void done(void *d, struct ext_workspace_manager_v1 *m) {}
static void finished(void *d, struct ext_workspace_manager_v1 *m) {}
static const struct ext_workspace_manager_v1_listener on_manager = {new_group, new_workspace, done, finished};

static void global(void *d, struct wl_registry *r, uint32_t n, const char *interface, uint32_t v) {
    if (!strcmp(interface, "ext_workspace_manager_v1")) {
        manager = wl_registry_bind(r, n, &ext_workspace_manager_v1_interface, 1);
        ext_workspace_manager_v1_add_listener(manager, &on_manager, NULL);
    } else if (!strcmp(interface, "wl_output")) wl_registry_bind(r, n, &wl_output_interface, 1);
}
static void global_remove(void *d, struct wl_registry *r, uint32_t n) {}
static const struct wl_registry_listener on_registry = {global, global_remove};

int main(int argc, char **argv) {
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) return 2;
    wl_registry_add_listener(wl_display_get_registry(display), &on_registry, NULL);
    for (int i = 0; i < 3; i++) wl_display_roundtrip(display);
    if (!manager) return puts("no protocol"), 1;
    if (argc == 3) {
        for (int i = 0; i < workspace_count; i++)
            if (workspaces[i].group == &groups[atoi(argv[1])] && !strcmp(workspaces[i].name, argv[2])) ext_workspace_handle_v1_activate(workspaces[i].handle);
        ext_workspace_manager_v1_commit(manager);
        for (int i = 0; i < 3; i++) wl_display_roundtrip(display);
    }
    for (int g = 0; g < group_count; g++) {
        if (groups[g].gone) continue;
        printf("%d:", groups[g].outputs);
        for (int i = 0; i < workspace_count; i++)
            if (!workspaces[i].gone && workspaces[i].group == &groups[g]) printf(" %s%s", workspaces[i].name, workspaces[i].state & 1 ? "*" : "");
        puts("");
    }
    return 0;
}
