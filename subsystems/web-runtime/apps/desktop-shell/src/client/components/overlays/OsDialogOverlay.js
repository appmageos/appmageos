import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { OsWindowManager } from "@appmage/app-sdk/hosting";

/** One pre-created, session-scoped dialog host below the shell overlay layer. */
export class OsDialogOverlay extends DesktopComponentBase {
  static styles = `
    .os-dialog-overlay{position:relative;inline-size:100vw;block-size:100vh;overflow:hidden;background:transparent}
    .os-dialog-overlay>.dialog-component-host{position:absolute;inset:0}
    .os-dialog-overlay .orp,.os-dialog-overlay .oud{padding:0;background:transparent}
    .os-dialog-overlay .orp-card,.os-dialog-overlay .oud-card{inline-size:100%;max-block-size:100%;box-sizing:border-box}
  `;

  constructor(appClient, config={}) {
    super(appClient, config);
    this.activeTransient = null;
  }

  async render() {
    this.applyStyles("OsDialogOverlay-style", this.constructor.styles);
    this.element = this.el("main", "os-dialog-overlay");
    this.host = this.el("div", "dialog-component-host");
    this.element.append(this.host);
    this.picker = await this.createManagedComponent("OsResourcePicker", this.host, {
      name:"dialog-resource-picker", type:"OsResourcePicker"
    });
    this.dialog = await this.createManagedComponent("OsUnifiedDialog", this.host, {name:"dialog-message",type:"OsUnifiedDialog"});
    this.dialog.element.style.display="none";
    const socket=this.appClient?.socket||this.appClient?.rpcClient?.socket||window.appClient?.socket||window.appClient?.rpcClient?.socket;
    if (socket) {
      this.registerHost=()=>this.rpc("DesktopWindowRpc.registerTransientSurfaceHost",{role:"dialog_overlay"}).catch(error=>this.log.error("host registration failed",error));
      this.onOpen=request=>{if(!["resource_picker","dialog"].includes(request?.component)||(request.requestId===this.activeTransient?.requestId&&request.generation===this.activeTransient?.generation))return;this.activeTransient=request;this.picker.element.style.display=request.component==="resource_picker"?"":"none";this.dialog.element.style.display=request.component==="dialog"?"":"none";const kind=request.props?.kind||"multi",size=request.component==="dialog"?{width:480,height:request.props?.type==="prompt"?300:250}:kind==="file"?{width:680,height:596}:kind==="form"?{width:720,height:700}:kind==="schedule"?{width:560,height:360}:{width:620,height:440};(request.component==="dialog"?this.dialog:this.picker).activate(request);OsWindowManager.configureWindow("dialog_overlay",{...size,visible:true,keyboardMode:request.behavior?.keyboard||"exclusive"});};
      this.onUpdate=event=>{if(event?.requestId!==this.activeTransient?.requestId||event?.generation!==this.activeTransient?.generation)return;this.activeTransient={...this.activeTransient,props:{...(this.activeTransient.props||{}),...(event.patch?.props||{})}};this.picker.activate(this.activeTransient);};
      this.onClose=event=>{if(event?.requestId!==this.activeTransient?.requestId||event?.generation!==this.activeTransient?.generation)return;this.hide();};
      socket.on("connect",this.registerHost);socket.on("transient-surface-host-discovery",this.registerHost);socket.on("transient-surface-open",this.onOpen);socket.on("transient-surface-update",this.onUpdate);socket.on("transient-surface-close",this.onClose);
      void this.registerHost();
    }
    document.addEventListener("keydown",event=>{if(event.key==="Escape"&&this.activeTransient?.behavior?.dismissOnEscape!==false){event.preventDefault();this.dismiss("escape");}});
    return this.element;
  }

  dismiss(reason) { const active=this.activeTransient;if(!active)return;this.rpc("DesktopWindowRpc.closeTransientSurface",{requestId:active.requestId,generation:active.generation,reason}).catch(()=>this.hide()); }
  hide() { this.picker?.deactivate?.();this.dialog?.deactivate?.();this.activeTransient=null;OsWindowManager.configureWindow("dialog_overlay",{visible:false,keyboardMode:"none"}); }
}
