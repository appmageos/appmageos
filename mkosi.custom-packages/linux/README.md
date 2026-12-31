# linux: classic Binder instead of rust_binder

This optional experiment selects classic Binder instead of Rust Binder.
The test VM uses the stock Arch kernel. The fragment has not been shown to fix
the observed graphics restarts. See the
[Binder comparison](../../project/docs/architecture/specs/linux-boxes.md#binder-comparison-on-rig-box-rig-03-a6d5835b)
before considering a kernel change.

## Implementation task

One successful August test ran without a custom kernel.
A later local test could have used a different kernel. That history
cannot be inferred from today's package directory.

The fragment alone has no effect on the image. A local kernel installed
only on a running system will not carry over into a fresh image. The
current build checks packages in `.runtime/custom-packages` against
`mkosi.custom-packages/image-allowlist.json`. An unapproved kernel there
would fail the build. For a future approved comparison record the exact
package digest, guest image pair, booted kernel configuration, renderer
and observed results for each run.

The build also needs a file `source-commit` with the reviewed commit of
Arch's `linux` packaging. There is none until the experiment is approved.

## Related

[Linux 7.3 Kconfig](https://github.com/torvalds/linux/blob/v7.3/drivers/android/Kconfig)
makes C and Rust Binder mutually exclusive build choices. The
[upstream development tree](https://github.com/torvalds/linux/blob/master/drivers/android/Kconfig)
no longer exposes the C option at this review. Do not assume the latest
packaging branch can run this experiment. Confirm the matched source
tree and verify the resulting configuration before boot testing.
