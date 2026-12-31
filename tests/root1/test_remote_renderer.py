"""The private remote desktop draws on a graphics card only when that card really gives it a buffer, else with the processor.
No real card is used: the folder of the cards is a made-up one and libgbm is a stand-in."""
import pathlib, shutil, subprocess, tempfile, unittest

SOURCE = pathlib.Path(__file__).resolve().parents[2] / "subsystems/web-runtime/remote-sessiond/pam_session.c"
PAM = """typedef struct pam_handle pam_handle_t;
struct pam_message { int msg_style; const char *msg; }; struct pam_response { char *resp; int resp_retcode; };
struct pam_conv { int (*conv)(int, const struct pam_message **, struct pam_response **, void *); void *appdata_ptr; };
enum { PAM_SUCCESS, PAM_BUF_ERR, PAM_CONV_ERR, PAM_SYSTEM_ERR, PAM_USER_UNKNOWN, PAM_PROMPT_ECHO_OFF, PAM_PROMPT_ECHO_ON, PAM_ERROR_MSG,
       PAM_TEXT_INFO, PAM_TTY, PAM_RHOST, PAM_USER, PAM_ESTABLISH_CRED, PAM_DELETE_CRED };
int pam_start(const char *, const char *, const struct pam_conv *, pam_handle_t **); int pam_end(pam_handle_t *, int);
int pam_set_item(pam_handle_t *, int, const void *); int pam_putenv(pam_handle_t *, const char *); char **pam_getenvlist(pam_handle_t *);
int pam_authenticate(pam_handle_t *, int); int pam_acct_mgmt(pam_handle_t *, int); int pam_setcred(pam_handle_t *, int);
int pam_open_session(pam_handle_t *, int); int pam_close_session(pam_handle_t *, int); const char *pam_strerror(pam_handle_t *, int);
"""
HARNESS = """#define main program_main
#include "%s"
#undef main
int main(void) {
    configure_renderer();
    const char *card = getenv("WLR_RENDER_DRM_DEVICE"), *how = getenv("WLR_RENDERER");
    printf("%%s %%s", card ? strrchr(card, '/') + 1 : "-", how ? how : "-");
    return 0;
}
"""
# What a card does is written in its made-up node.
GBM = """#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static char does[32];
void *gbm_create_device(int fd) { return read(fd, does, 31) > 0 ? does : NULL; }
void *gbm_bo_create(void *d, unsigned w, unsigned h, unsigned f, unsigned u) {
    (void) w; (void) h; (void) f; (void) u; puts("noise of a driver"); fflush(stdout);
    if (!strcmp(d, "crashes")) abort();
    return !strcmp(d, "draws") ? d : NULL;
}
"""


@unittest.skipUnless(shutil.which("cc"), "no C compiler here")
class RemoteRenderer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = pathlib.Path(tempfile.mkdtemp()); cls.addClassCleanup(shutil.rmtree, cls.dir)
        for name, text in (("security/pam_appl.h", PAM), ("harness.c", HARNESS % SOURCE), ("gbm.c", GBM)):
            (cls.dir / name).parent.mkdir(exist_ok=True); (cls.dir / name).write_text(text)
        (cls.dir / "lib").mkdir(); (cls.dir / "none").mkdir()
        cc = ["cc", "-Wall", "-Wextra", "-Werror"]
        subprocess.run([*cc, "-shared", "-fPIC", "-o", cls.dir / "lib/libgbm.so.1", cls.dir / "gbm.c"], check=True)
        subprocess.run([*cc, f"-I{cls.dir}", f'-DDRI_FOLDER="{cls.dir}/dri"', "-Wl,--unresolved-symbols=ignore-all", "-o", cls.dir / "harness", cls.dir / "harness.c"], check=True)

    def chosen(self, *cards):
        folder = self.dir / "dri"; shutil.rmtree(folder, ignore_errors=True); folder.mkdir()
        for index, does in enumerate(cards, 128): (folder / f"renderD{index}").write_text(does)
        return subprocess.run([self.dir / "harness"], env={"LD_LIBRARY_PATH": str(self.dir / "lib"), "WLR_RENDERER": "was-set"}, capture_output=True, text=True, timeout=30).stdout

    def test_a_card_that_draws_is_used(self):
        self.assertEqual(self.chosen("draws"), "renderD128 -")

    def test_a_card_that_opens_but_gives_no_buffer_is_passed_over(self):
        self.assertEqual(self.chosen("refuses"), "- pixman")
        self.assertEqual(self.chosen("refuses", "draws"), "renderD129 -")

    def test_a_driver_that_crashes_does_not_end_the_sign_in(self):
        self.assertEqual(self.chosen("crashes"), "- pixman")

    def test_without_a_card_the_processor_draws(self):
        self.assertEqual(self.chosen(), "- pixman")

    def test_a_driver_is_loaded_only_after_the_rights_of_root_are_gone(self):
        code = SOURCE.read_text()
        self.assertLess(code.index("setuid(user->pw_uid) != 0"), code.index("        configure_renderer();"))


if __name__ == "__main__":
    unittest.main()
