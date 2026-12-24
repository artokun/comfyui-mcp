# ComfyUI with the MCP Agent Panel

ComfyUI, ComfyUI Manager and the Agent Panel, ready to use. The agent runs on your own computer, with your own AI account. The pod only runs ComfyUI.

Deploy link: https://console.runpod.io/deploy?template=bnqtkvcer3&ref=dkx71w9b
This template and our link earn us money.

## New: this pod stops itself when nobody uses it

After **10 minutes** without activity and with an idle GPU, the pod stops. Your files in /workspace stay.

- **Change the time:** before you deploy, set the environment variable `IDLE_STOP_MINUTES`, for example to `60`.
- **Turn it off:** set it to `0`. The pod then runs, and bills, until you stop it.
- **On a running pod:** type `idle-stop set 60` in a terminal on the pod. This lasts until the pod restarts.
- **Counts as activity:** using ComfyUI with your mouse or keyboard, chatting with the agent, running or queued jobs, downloads, installs, uploads, running notebooks and typing in a terminal.
- **Does not count:** a browser tab that is open but that nobody uses.
- **A stopped pod still costs money:** you keep paying for its storage. See "What storage costs".
- **Do not rely on the automatic stop alone.** If the pod cannot tell whether it is in use, it stays on and keeps costing money. Look at your pod on RunPod now and then, and stop it there when you are done.
- **Your card may be gone:** a stopped pod keeps its files, but someone else can take its card, and then it cannot start until one is free. With a network volume you can start a new pod on another card in the same data center and keep your files.
- **Save your workflow** before you leave the pod alone.
- **Use version 1.2.3 or newer** of the ComfyUI MCP app or bridge. Older versions stop a connected pod after 15 idle minutes, whatever you set here.

## Treat your pod's address like a password

**Treat the pod's address like a password.** ComfyUI on port 3000 does not ask for one. Give the address only to people you trust with everything on the pod, and do not post it or show it in a screenshot or video.

## Jupyter, VS Code and File Browser

Each pod makes its own random passwords for JupyterLab (port 8888), VS Code (port 8081) and File Browser (port 8083).

**Where to find them:** open your pod on RunPod's [Pods page](https://console.runpod.io/pods), click **Connect**, open the web terminal and type `pod-passwords`. The File Browser username is `admin`. The passwords stay the same when you stop and start the pod.

## Which card?

- **First choice:** RTX 5090 (32 GB).
- **No 5090 free?** Take an RTX 4090 (24 GB), or an RTX PRO 6000 (96 GB) for large video models.
- **Other cards:** L40S (48 GB), or A40 (48 GB), which is older and slower.

We have tested this image on an RTX 4090 and an RTX A4500. The image's PyTorch supports the other cards listed here, but we have not tested them yet.

**Choose CUDA 13.0 or newer** if you can filter by CUDA version. This image does not start on older hosts.

## Storage: choose before you deploy

- **Container disk:** keep 50 GB. It is wiped when the pod stops.
- **/workspace** holds your models, workflows, custom nodes, inputs and outputs. It starts at **100 GB**.
- **You can make /workspace larger later, but never smaller.** Use **Edit Pod** in Runpod. This resets a running pod: jobs stop, and everything outside /workspace is wiped. Your files in /workspace stay.
- **Volume disk** (the default) belongs to this pod. Deleting the pod deletes it.
- **Network volume** survives deleting the pod, and you can attach it to a new one. Select it when you deploy and mount it at /workspace. It needs Secure Cloud, and ties you to the cards in its data center.

## What storage costs

| | While the pod runs | While it is stopped |
|---|---|---|
| /workspace, 100 GB volume disk | about $10 a month | about **$20** a month |
| Container disk, 50 GB | about $5 a month | nothing |

Checked on 23 December 2026. Current prices: https://docs.runpod.io/pods/pricing

- A pod that stopped itself still pays the "stopped" price.
- **Deleting the pod (Terminate) ends these charges and deletes the files.** Download what you want to keep first.
- A network volume is billed separately until you delete the volume itself.
- If your balance reaches $0, Runpod deletes a pod that has no network volume. Its files cannot be recovered.

## Connect

1. In Runpod, expand your pod and click **Connect**.
2. Under **HTTP Services**, open port **3000**. That is ComfyUI. If it says it is starting, wait: the page reloads by itself.
3. Copy that address. It looks like https://YOUR-POD-ID-3000.proxy.runpod.net
4. In a terminal on your own computer (needs Node.js), run:

       npx -y comfyui-mcp@latest connect https://YOUR-POD-ID-3000.proxy.runpod.net

5. Leave it running, and open the pairing link it prints. Keep that link private.
6. Open the **Agent** panel in ComfyUI. If it says **Connect**, press it.

<!-- WITH THE APP: START. Delete this block until the app can be downloaded. -->
### With the app

Do steps 1 to 3 above. You do not need the terminal command.

1. In the app, open the **ComfyUI** tab.
2. Paste the address under **Add another** and press **Add**.
3. Press **Open ComfyUI**.
4. Open the **Agent** panel in ComfyUI. If it says **Connect**, press it.
<!-- WITH THE APP: END -->

## If something is wrong

- **ComfyUI never appears:** open the pod's logs. If they say the driver is too old, terminate the pod and deploy on a host with CUDA 13.0 or newer. If there are no logs at all, terminate it and try another host.
- **Downloads fail or files are empty:** /workspace is probably full. Make the volume larger.
- **The pod stopped by itself:** nobody used it for 10 minutes. If the pod could not check everything, it waits 2 hours instead, and its log says so. Start it again in Runpod. If Runpod says there are not enough free GPUs, try again later. See the top of this page to change the time.

Help: https://github.com/artokun/comfyui-mcp
