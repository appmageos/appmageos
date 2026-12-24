// For signs.py: a program that is not the shell but calls its surface what the shell calls the sign of a remote
// session. "window" opens an ordinary window, "layer" a layer surface.
#include <gtk/gtk.h>
#include <gtk4-layer-shell.h>
#include <string.h>

int main(int argc, char **argv)
{
    g_set_prgname("appmage-remote-sign");
    gtk_init();
    GtkWindow *window = GTK_WINDOW(gtk_window_new());
    gtk_window_set_default_size(window, 300, 200);
    if (argc > 1 && !strcmp(argv[1], "layer")) {
        gtk_layer_init_for_window(window);
        gtk_layer_set_layer(window, GTK_LAYER_SHELL_LAYER_OVERLAY);
        gtk_layer_set_namespace(window, "appmage-remote-sign");
    }
    gtk_window_present(window);
    g_main_loop_run(g_main_loop_new(NULL, FALSE));
}
