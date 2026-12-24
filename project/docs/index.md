---
title: AppMageOS Documentation
description: Documentation for installing, using, understanding and developing AppMageOS.
template: landing
guide: portal
version: 0.1.0
last_updated: 2026-12-21
maturity: preview
---

<style>
.docs-main > .breadcrumbs { display: none; }
.docs-content-container:has(.docs-portal-landing) { padding-top: 32px !important; }
</style>

<div class="docs-portal-landing"></div>

<div class="text-center py-5 mb-5 rounded-4 shadow-sm px-4" style="background: var(--docs-card-bg); border: 1px solid var(--docs-border); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);">
    <h1 class="display-4 fw-extrabold font-display mb-3" style="letter-spacing: -0.03em;">AppMageOS Documentation</h1>
    <p class="lead text-secondary max-w-2xl mx-auto mb-4" style="max-width: 720px; margin: 0 auto; font-size: 1.15rem; color: var(--docs-text-muted);">
        AppMageOS is an immutable, composable operating platform designed for humans, organizations and AI agents.
    </p>
    <div class="d-flex justify-content-center gap-3 flex-wrap mt-2">
        <a href="/docs/user" class="btn btn-lg btn-primary">
            <i class="bi bi-book"></i>
            <span>User Guide &mdash; Start Here</span>
        </a>
        <a href="/docs/user/getting-started/running-in-a-vm" class="btn btn-lg btn-ghost">
            <i class="bi bi-display"></i>
            <span>Evaluate in QEMU/KVM</span>
        </a>
        <a href="/faq" class="btn btn-lg btn-ghost">
            <i class="bi bi-question-circle"></i>
            <span>Questions? Read the FAQ</span>
        </a>
    </div>
</div>

## Documentation Centers

<div class="row g-4 mb-5">
    <div class="col-lg-4 col-md-6">
        <div class="card h-100 shadow-sm rounded-4 position-relative overflow-hidden" style="background: var(--docs-card-bg); border: 1px solid var(--docs-border); backdrop-filter: blur(12px);">
            <div class="position-absolute top-0 end-0 m-3 badge rounded-pill px-3 py-2 font-display" style="background: var(--docs-primary); color: #fff;">Primary</div>
            <div class="card-body p-4 d-flex flex-column">
                <div class="rounded-3 d-inline-flex align-items-center justify-content-center mb-3" style="width: 52px; height: 52px; font-size: 1.6rem; background: rgba(155, 124, 255, 0.15); color: var(--docs-primary);">
                    <i class="bi bi-compass"></i>
                </div>
                <h2 class="h3 font-display fw-bold mb-2">User Guide</h2>
                <p class="mb-4 flex-grow-1" style="font-size: 0.95rem; line-height: 1.6; color: var(--docs-text-muted);">
                    For people evaluating or using AppMageOS. Covers installation, VM setup, desktop navigation, settings, built-in apps, personalization, AppCenter, Android &amp; Windows compatibility, OSPortal fleet enrollment, and troubleshooting.
                </p>
                <a href="/docs/user" class="btn btn-primary">
                    <span>Open User Guide</span>
                    <i class="bi bi-arrow-right"></i>
                </a>
            </div>
        </div>
    </div>
    <div class="col-lg-4 col-md-6">
        <div class="card h-100 shadow-sm rounded-4" style="background: var(--docs-card-bg); border: 1px solid var(--docs-border); backdrop-filter: blur(12px);">
            <div class="card-body p-4 d-flex flex-column">
                <div class="rounded-3 d-inline-flex align-items-center justify-content-center mb-3" style="width: 52px; height: 52px; font-size: 1.6rem; background: rgba(53, 227, 161, 0.15); color: #35e3a1;">
                    <i class="bi bi-diagram-3"></i>
                </div>
                <h2 class="h3 font-display fw-bold mb-2">Architecture Guide</h2>
                <p class="mb-4 flex-grow-1" style="font-size: 0.95rem; line-height: 1.6; color: var(--docs-text-muted);">
                    Technical design and implementation of AppMageOS internals, services, compositor boundaries, storage persistence, and security isolation.
                </p>
                <a href="/docs/architecture" class="btn btn-ghost">
                    <span>View Specs</span>
                    <i class="bi bi-arrow-right"></i>
                </a>
            </div>
        </div>
    </div>
    <div class="col-lg-4 col-md-6">
        <div class="card h-100 shadow-sm rounded-4" style="background: var(--docs-card-bg); border: 1px solid var(--docs-border); backdrop-filter: blur(12px);">
            <div class="card-body p-4 d-flex flex-column">
                <div class="rounded-3 d-inline-flex align-items-center justify-content-center mb-3" style="width: 52px; height: 52px; font-size: 1.6rem; background: rgba(54, 217, 255, 0.15); color: #36d9ff;">
                    <i class="bi bi-code-slash"></i>
                </div>
                <h2 class="h3 font-display fw-bold mb-2">Developer Guide</h2>
                <p class="mb-4 flex-grow-1" style="font-size: 0.95rem; line-height: 1.6; color: var(--docs-text-muted);">
                    Building AppMageOS, developing web-native applications, compiling shell components, working with the source tree, and contributing.
                </p>
                <a href="/docs/developer" class="btn btn-ghost">
                    <span>Developer Hub</span>
                    <i class="bi bi-arrow-right"></i>
                </a>
            </div>
        </div>
    </div>
</div>

<div class="row g-4 mb-5">
    <div class="col-md-5">
        <div class="p-4 rounded-4 shadow-sm h-100" style="background: var(--docs-card-bg); border: 1px solid var(--docs-border); backdrop-filter: blur(12px);">
            <h3 class="h5 font-display fw-bold mb-3 d-flex align-items-center gap-2">
                <i class="bi bi-rocket-takeoff text-primary"></i> Getting Started
            </h3>
            <ul class="list-unstyled mb-0 d-flex flex-column gap-2" style="font-size: 0.95rem;">
                <li><a href="/docs/user/getting-started/download-and-verify" class="hover-primary d-flex align-items-center gap-2 py-1"><i class="bi bi-download text-muted"></i> Download &amp; Verify Images</a></li>
                <li><a href="/docs/user/getting-started/system-requirements" class="hover-primary d-flex align-items-center gap-2 py-1"><i class="bi bi-cpu text-muted"></i> System Requirements</a></li>
                <li><a href="/docs/user/getting-started/running-in-a-vm" class="hover-primary d-flex align-items-center gap-2 py-1"><i class="bi bi-hdd-network text-muted"></i> Run in QEMU / KVM</a></li>
                <li><a href="/docs/user/technical-preview/known-issues" class="hover-primary d-flex align-items-center gap-2 py-1"><i class="bi bi-exclamation-triangle text-muted"></i> Known Issues &amp; Limitations</a></li>
            </ul>
        </div>
    </div>
    <div class="col-md-7">
        <div class="p-4 rounded-4 shadow-sm h-100" style="background: var(--docs-card-bg); border: 1px solid var(--docs-border); backdrop-filter: blur(12px);">
            <h3 class="h5 font-display fw-bold mb-3 d-flex align-items-center gap-2">
                <i class="bi bi-signpost-split text-primary"></i> Popular User Journeys
            </h3>
            <div class="row g-2">
                <div class="col-sm-6">
                    <a href="/docs/user/getting-started/running-in-a-vm" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-play-circle text-primary me-2"></i> Get AppMageOS Running
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/desktop" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-display text-primary me-2"></i> Explore the Desktop
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/desktop/personalization" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-palette text-primary me-2"></i> Personalize AppMageOS
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/app-center" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-bag text-primary me-2"></i> Install Software
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/android" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-android2 text-primary me-2"></i> Run Android Apps
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/windows" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-windows text-primary me-2"></i> Run Windows Apps
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/magelink" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-globe text-primary me-2"></i> Enroll with OSPortal
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/remote-desktop" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-laptop text-primary me-2"></i> Remote Access a Machine
                    </a>
                </div>
                <div class="col-sm-6">
                    <a href="/docs/user/ai-and-automation" class="d-block p-2 rounded text-decoration-none text-body hover-primary" style="font-size: 0.9rem;">
                        <i class="bi bi-robot text-primary me-2"></i> Use os-cfg Automation
                    </a>
                </div>
            </div>
        </div>
    </div>
</div>
