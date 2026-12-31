/* A window with one page that prints every key it gets. usage: recorder <title> <html file> <record: 0|1>
 * With 1 it asks the compositor to let shortcuts through, as the shell does for Settings (supervisor.rs, "record-shortcut"). */
#include <stdlib.h>
#include <webkit/webkit.h>

static void on_keys(WebKitUserContentManager *manager, JSCValue *value, gpointer data)
{
    char *text = jsc_value_to_string(value);
    printf("%s\n", text);
    fflush(stdout);
    g_free(text);
}

static void on_map(GtkWidget *window, gpointer data)
{
    gdk_toplevel_inhibit_system_shortcuts(GDK_TOPLEVEL(gtk_native_get_surface(GTK_NATIVE(window))), NULL);
}

static void on_destroy(GtkWidget *window, gpointer loop)
{
    g_main_loop_quit(loop);
}

int main(int argc, char **argv)
{
    char *html = NULL;
    if (argc != 4 || !g_file_get_contents(argv[2], &html, NULL, NULL)) return 2;
    gtk_init();
    GMainLoop *loop = g_main_loop_new(NULL, FALSE);
    GtkWidget *window = gtk_window_new(), *view = webkit_web_view_new();
    WebKitUserContentManager *manager = webkit_web_view_get_user_content_manager(WEBKIT_WEB_VIEW(view));
    g_signal_connect(manager, "script-message-received::keys", G_CALLBACK(on_keys), NULL);
    webkit_user_content_manager_register_script_message_handler(manager, "keys", NULL);
    gtk_window_set_title(GTK_WINDOW(window), argv[1]);
    gtk_window_set_default_size(GTK_WINDOW(window), 600, 400);
    gtk_window_set_child(GTK_WINDOW(window), view);
    if (atoi(argv[3])) g_signal_connect_after(window, "map", G_CALLBACK(on_map), NULL);
    g_signal_connect(window, "destroy", G_CALLBACK(on_destroy), loop);
    webkit_web_view_load_html(WEBKIT_WEB_VIEW(view), html, NULL);
    gtk_window_present(GTK_WINDOW(window));
    gtk_widget_grab_focus(view);
    g_main_loop_run(loop);
    return 0;
}
