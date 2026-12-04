//! mDNS 发现后的拨号决策(纯函数,零网络)。
//!
//! 发现回调运行在 mdns-sd 的线程上,不能在里面 await;真正的拨号交给装配层的
//! 监督循环。这里只回答「这条发现记录该不该拨、拨哪个地址」,外部状态(允许列表、
//! 会话表、拨号台账)一律由调用方注入 —— 与 MoonBit `cliapp/discovery_dial.mbt`
//! 同形,单测不需要起 discovery 或 daemon。
//!
//! 守卫顺序是刻意的:先挡自身(否则同机多实例会自连),再挡未授权(否则删掉设备后
//! mDNS 会立刻把它连回来,握手能过但不同步,界面显示「在线」比离线更误导),再挡
//! 已连接与拨号中,最后才校验地址形状。

/// 一条发现记录的处置结果。`Dial` 带的是已拼好的 WebSocket URL。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MdnsDialDecision {
    Dial(String),
    SkipSelf,
    SkipNotAllowed,
    SkipConnected,
    SkipDialing,
    SkipBadAddress,
}

/// 地址选择:源 IP 优先(A 记录可能指向不存在的 mDNS 主机名),SRV target 兜底。
/// 端口 0 与空 host 都不合法。
pub fn mdns_dial_url(host: &str, port: u16, address: Option<&str>) -> Option<String> {
    let chosen = address
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(host);
    if chosen.trim().is_empty() || port == 0 {
        return None;
    }
    Some(format!("ws://{chosen}:{port}"))
}

/// 按守卫顺序判定一条发现记录。`dialing` 指该设备已有拨号任务,由调用方按设备
/// 台账给出;装配层从发现表重建名册时不传它(名册本身就是台账)。
#[allow(clippy::too_many_arguments)]
pub fn plan_mdns_dial(
    device_id: &str,
    self_device_id: &str,
    allowed: bool,
    connected: bool,
    dialing: bool,
    host: &str,
    port: u16,
    address: Option<&str>,
) -> MdnsDialDecision {
    if device_id.is_empty() || device_id == self_device_id {
        return MdnsDialDecision::SkipSelf;
    }
    if !allowed {
        return MdnsDialDecision::SkipNotAllowed;
    }
    if connected {
        return MdnsDialDecision::SkipConnected;
    }
    if dialing {
        return MdnsDialDecision::SkipDialing;
    }
    match mdns_dial_url(host, port, address) {
        Some(url) => MdnsDialDecision::Dial(url),
        None => MdnsDialDecision::SkipBadAddress,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guards_fire_in_order() {
        let peer = ("OTHERDEV001", "node.local", 22000_u16, Some("192.168.1.9"));
        let plan = |id, self_id, allowed, connected, dialing| {
            plan_mdns_dial(
                id, self_id, allowed, connected, dialing, peer.1, peer.2, peer.3,
            )
        };
        // 自身与空 id 在最前,即便后续条件全放行也不能拨
        assert_eq!(
            plan("SELFDEV001", "SELFDEV001", true, false, false),
            MdnsDialDecision::SkipSelf
        );
        assert_eq!(
            plan("", "SELFDEV001", true, false, false),
            MdnsDialDecision::SkipSelf
        );
        assert_eq!(
            plan("OTHERDEV001", "SELFDEV001", false, true, true),
            MdnsDialDecision::SkipNotAllowed
        );
        assert_eq!(
            plan("OTHERDEV001", "SELFDEV001", true, true, true),
            MdnsDialDecision::SkipConnected
        );
        assert_eq!(
            plan("OTHERDEV001", "SELFDEV001", true, false, true),
            MdnsDialDecision::SkipDialing
        );
        assert_eq!(
            plan("OTHERDEV001", "SELFDEV001", true, false, false),
            MdnsDialDecision::Dial("ws://192.168.1.9:22000".into())
        );
    }

    #[test]
    fn address_prefers_source_ip_and_falls_back_to_srv_target() {
        assert_eq!(
            mdns_dial_url("node.local", 22000, Some("10.0.0.7")),
            Some("ws://10.0.0.7:22000".into())
        );
        assert_eq!(
            mdns_dial_url("node.local", 22000, Some("")),
            Some("ws://node.local:22000".into())
        );
        assert_eq!(
            mdns_dial_url("node.local", 22000, None),
            Some("ws://node.local:22000".into())
        );
        assert_eq!(mdns_dial_url("", 22000, None), None);
        assert_eq!(mdns_dial_url("node.local", 0, Some("10.0.0.7")), None);
    }
}
