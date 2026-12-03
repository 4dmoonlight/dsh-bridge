# dsh-cross-device

在 **DeepSeek Harness** 的「跨设备」可找到登录同一 Google 账号的设备。点击已配对且在线的设备，在新标签页打开它实际运行的 DSH Web（插件、侧栏、工作区和会话）。不镜像屏幕，不在本机重画会话界面。

配套服务端:[dsh-bridge](https://github.com/4dmoonlight/dsh-bridge)。

## 安装

需要支持 Web 的 DSH（已用 0.2.2-rc.5 验证）。

```bash
git clone https://github.com/4dmoonlight/dsh-bridge.git
cd dsh-bridge/packages/dsh-cross-device
./scripts/install.sh
```

脚本用 `dsh plugin add link:<本目录>` 把插件注册成 profile 的 pnpm 依赖，同时写进 `dsh.profile.bundles`，并清理旧版脚本留下的手写挂载行。默认装进 `~/.dsh/profiles/web`，装到别的 profile 时名字或路径都可以:

```bash
DSH_PROFILE=desktop ./scripts/install.sh
DSH_PROFILE=~/.dsh/profiles/desktop ./scripts/install.sh
```

插件以软链方式挂载，**克隆目录不能移动或删除**；升级就是 `git pull` 后重启 DSH。不要手工把插件拷贝进 `node_modules/`:pnpm 会把它当多余包，下一次 `dsh plugin add` 或 dshmarket 安装就清掉。

**重启 DSH 生效**，侧边栏会出现 `⇄` 图标。

## 配置

打开插件配置(或直接改 `~/.dsh/cross-device/config.json`,权限 0600):

```json
{
  "hub_url": "https://hub.example.com",
  "hub_token": "<hub 的实例 token>",
  "device_id": "<首次启动自动生成的 UUID>",
  "device_name": "<默认取主机名,可改>",
  "enabled": true
}
```

以上是原有会话同步配置；不要把实例令牌分发给其他设备。启用 Google 登录只需在 Hub 配一次 OAuth，之后两台机器在「跨设备」用同一个 Google 账号登录即可，无需实例令牌和邀请码。两台 Mac 互访需另外交换设备配对卡。旧的会话同步接口（含 iOS）仍保留兼容，不授予远程打开权限。

### 打开原版 DSH Web

1. 更新 Hub 和两边的插件。在「跨设备」用同一个 Google 账号登录。
2. 如需优先使用 FRP，先填写本机专属的公网代理地址，例如 `frp.example.com:6002`。分配一个与手机插件不同的端口。
3. 两台 Mac 各点「显示本机配对卡」，通过隔空投送等可信渠道交换，在对方设备旁「导入配对卡」。
4. 在任一台 Mac 点击对方的「打开 Web」。DSH 重启后自动恢复已配对设备的访问。FRP 和 Hub 备用线路均在两台 Mac 间使用双向认证的 TLS 1.3。

点击「解除配对」会断开现有连接并撤销对方的访问权限。受控范围是目标 DSH Web，不是屏幕共享。详见 [Web 接入说明](../../docs/WEB-ACCESS.md)。

## 卸载

```bash
./scripts/install.sh --uninstall
```

脚本会 `dsh plugin remove dsh-cross-device` 并移除残留软链。设备配置保留在 `~/.dsh/cross-device`，要彻底清除请手动删除。

## 工作方式

- 每 25 秒心跳,每 15 秒按文件 mtime 增量扫描 `~/.dsh/sessions`
- 新消息增量推送到 hub,按 `msg_id` 幂等去重
- 推送水位按 hub 地址隔离:换 hub 会重新全量推送
- 设备状态每 25 秒向 Hub 更新；Web 专属设备令牌独立于会话同步，只留在插件后端
- 插件 API 使用 DSH 的同源与所有者登录检查；更换会话同步 `hub_url` 必须重新提供 token

## 安全说明

hub 侧存的是**明文会话内容**,token 等同密码,可读全部会话。请只在自建 hub 上使用。

## 自检

```bash
node --check lib/scan.js
node scripts/selftest-scan.js   # 用本机真实会话文件验证解析
```
