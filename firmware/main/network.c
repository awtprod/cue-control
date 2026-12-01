/*
 * Ethernet (W5500 over SPI) + Art-Net node + sACN receiver.
 *
 * Addressing: esp_netif starts the DHCP client on link up. lwIP is built with
 * AUTOIP and DHCP/AUTOIP cooperation (CONFIG_LWIP_AUTOIP), so after
 * CONFIG_LWIP_AUTOIP_TRIES unanswered DHCP DISCOVERs the interface claims a
 * 169.254.x.x link-local address while DHCP keeps trying in the background.
 */
#include "network.h"

#include <stdatomic.h>
#include <string.h>

#include "board.h"
#include "cue/artnet.h"
#include "cue/backoff.h"
#include "cue/sacn.h"
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_check.h"
#include "esp_eth.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "sdkconfig.h"
#include "shared_state.h"
#include "version.h"

static const char *TAG = "net";

#define RX_BUF_LEN 1500 /* a datagram that fills it is treated as oversize */

static esp_netif_t *s_netif;
static esp_eth_handle_t s_eth;
static uint8_t s_mac[6];
static uint8_t s_rx[RX_BUF_LEN];
static uint8_t s_reply[ARTNET_POLL_REPLY_LEN];
static uint16_t s_reply_count;

static atomic_uint s_art_dmx, s_art_rej, s_art_polls, s_art_invalid;
static atomic_uint s_sacn_data, s_sacn_rej, s_sacn_term, s_sacn_invalid, s_other_uni;

network_stats_t network_stats(void)
{
    network_stats_t s = {
        .artnet_dmx = atomic_load(&s_art_dmx),
        .artnet_rejected = atomic_load(&s_art_rej),
        .artnet_polls = atomic_load(&s_art_polls),
        .artnet_invalid = atomic_load(&s_art_invalid),
        .sacn_data = atomic_load(&s_sacn_data),
        .sacn_rejected = atomic_load(&s_sacn_rej),
        .sacn_terminated = atomic_load(&s_sacn_term),
        .sacn_invalid = atomic_load(&s_sacn_invalid),
        .other_universe = atomic_load(&s_other_uni),
    };
    return s;
}

uint32_t network_ip(void)
{
    if (s_netif == NULL) {
        return 0;
    }
    esp_netif_ip_info_t info;
    /* Reads the address lwIP actually uses, including an AUTOIP one. */
    if (esp_netif_get_ip_info(s_netif, &info) != ESP_OK) {
        return 0;
    }
    return info.ip.addr;
}

static void on_eth_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    (void)base;
    (void)data;
    switch (id) {
    case ETHERNET_EVENT_CONNECTED:
        shared_set_link(true);
        ESP_LOGI(TAG, "link up");
        break;
    case ETHERNET_EVENT_DISCONNECTED:
        shared_set_link(false);
        ESP_LOGW(TAG, "link down");
        break;
    case ETHERNET_EVENT_START:
        ESP_LOGI(TAG, "ethernet started");
        break;
    case ETHERNET_EVENT_STOP:
        shared_set_link(false);
        ESP_LOGW(TAG, "ethernet stopped");
        break;
    default:
        break;
    }
}

static void on_ip_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    (void)base;
    if (id == IP_EVENT_ETH_GOT_IP) {
        const ip_event_got_ip_t *ev = data;
        ESP_LOGI(TAG, "DHCP address " IPSTR, IP2STR(&ev->ip_info.ip));
    } else if (id == IP_EVENT_ETH_LOST_IP) {
        ESP_LOGW(TAG, "lost IP address");
    }
}

static esp_err_t ethernet_init(void)
{
    esp_err_t err = gpio_install_isr_service(0);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) { /* INVALID_STATE: already installed */
        ESP_LOGE(TAG, "gpio_install_isr_service: %s", esp_err_to_name(err));
        return err;
    }

    spi_bus_config_t bus = {
        .mosi_io_num = BOARD_W5500_MOSI_GPIO,
        .miso_io_num = BOARD_W5500_MISO_GPIO,
        .sclk_io_num = BOARD_W5500_SCLK_GPIO,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
    };
    ESP_RETURN_ON_ERROR(spi_bus_initialize(BOARD_W5500_SPI_HOST, &bus, SPI_DMA_CH_AUTO), TAG, "spi_bus_initialize");

    spi_device_interface_config_t dev = {
        .mode = 0,
        .clock_speed_hz = CONFIG_CUE_W5500_SPI_CLOCK_MHZ * 1000 * 1000,
        .queue_size = 20,
        .spics_io_num = BOARD_W5500_CS_GPIO,
    };
    eth_w5500_config_t w5500 = ETH_W5500_DEFAULT_CONFIG(BOARD_W5500_SPI_HOST, &dev);
    w5500.int_gpio_num = BOARD_W5500_INT_GPIO;

    eth_mac_config_t mac_cfg = ETH_MAC_DEFAULT_CONFIG();
    eth_phy_config_t phy_cfg = ETH_PHY_DEFAULT_CONFIG();
    phy_cfg.phy_addr = BOARD_W5500_PHY_ADDR;
    phy_cfg.reset_gpio_num = BOARD_W5500_RST_GPIO;

    esp_eth_mac_t *mac = esp_eth_mac_new_w5500(&w5500, &mac_cfg);
    if (mac == NULL) {
        ESP_LOGE(TAG, "esp_eth_mac_new_w5500 failed");
        return ESP_FAIL;
    }
    esp_eth_phy_t *phy = esp_eth_phy_new_w5500(&phy_cfg);
    if (phy == NULL) {
        ESP_LOGE(TAG, "esp_eth_phy_new_w5500 failed");
        return ESP_FAIL;
    }
    esp_eth_config_t eth_cfg = ETH_DEFAULT_CONFIG(mac, phy);
    ESP_RETURN_ON_ERROR(esp_eth_driver_install(&eth_cfg, &s_eth), TAG, "esp_eth_driver_install (is the W5500 there?)");
    ESP_RETURN_ON_ERROR(esp_eth_ioctl(s_eth, ETH_CMD_S_MAC_ADDR, s_mac), TAG, "set MAC");
    /* The W5500 blocks multicast in MACRAW mode by default; sACN needs it. */
    bool all_multicast = true;
    ESP_RETURN_ON_ERROR(esp_eth_ioctl(s_eth, ETH_CMD_S_ALL_MULTICAST, &all_multicast), TAG, "allow multicast");

    esp_netif_config_t netif_cfg = ESP_NETIF_DEFAULT_ETH();
    s_netif = esp_netif_new(&netif_cfg);
    if (s_netif == NULL) {
        ESP_LOGE(TAG, "esp_netif_new failed");
        return ESP_FAIL;
    }
    ESP_RETURN_ON_ERROR(esp_netif_set_hostname(s_netif, "cue-dmx"), TAG, "set hostname");
    esp_eth_netif_glue_handle_t glue = esp_eth_new_netif_glue(s_eth);
    if (glue == NULL) {
        ESP_LOGE(TAG, "esp_eth_new_netif_glue failed");
        return ESP_FAIL;
    }
    ESP_RETURN_ON_ERROR(esp_netif_attach(s_netif, glue), TAG, "esp_netif_attach");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(ETH_EVENT, ESP_EVENT_ANY_ID, on_eth_event, NULL), TAG,
                        "register ETH_EVENT");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_GOT_IP, on_ip_event, NULL), TAG,
                        "register GOT_IP");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_LOST_IP, on_ip_event, NULL), TAG,
                        "register LOST_IP");
    ESP_RETURN_ON_ERROR(esp_eth_start(s_eth), TAG, "esp_eth_start");
    return ESP_OK;
}

static void close_socket(int *fd)
{
    if (*fd >= 0) {
        if (close(*fd) != 0) {
            ESP_LOGW(TAG, "close(%d): errno %d", *fd, errno);
        }
        *fd = -1;
    }
}

static int open_udp(uint16_t port)
{
    int fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (fd < 0) {
        ESP_LOGE(TAG, "socket(): errno %d", errno);
        return -1;
    }
    int one = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)) != 0) {
        ESP_LOGW(TAG, "SO_REUSEADDR on port %u: errno %d", port, errno);
    }
    struct sockaddr_in addr = {
        .sin_family = AF_INET,
        .sin_port = htons(port),
        .sin_addr.s_addr = htonl(INADDR_ANY),
    };
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        ESP_LOGE(TAG, "bind port %u: errno %d", port, errno);
        close_socket(&fd);
        return -1;
    }
    return fd;
}

/* Opens *fd if it is closed. After a failure the next attempt waits a second,
 * without blocking the caller: the other socket keeps being serviced. */
static void ensure_udp(int *fd, uint16_t port, cue_backoff_t *retry)
{
    if (*fd >= 0) {
        return;
    }
    uint32_t now = (uint32_t)xTaskGetTickCount();
    if (!cue_backoff_due(retry, now, pdMS_TO_TICKS(1000))) {
        return;
    }
    *fd = open_udp(port);
    cue_backoff_result(retry, *fd >= 0, now);
}

static bool set_membership(int fd, uint32_t group_host_order, bool join)
{
    struct ip_mreq mreq = {
        .imr_multiaddr.s_addr = htonl(group_host_order),
        .imr_interface.s_addr = htonl(INADDR_ANY),
    };
    int opt = join ? IP_ADD_MEMBERSHIP : IP_DROP_MEMBERSHIP;
    if (setsockopt(fd, IPPROTO_IP, opt, &mreq, sizeof(mreq)) != 0) {
        return false;
    }
    return true;
}

static void handle_artnet(int fd, size_t len, const struct sockaddr_in *from)
{
    artnet_packet_t pkt;
    artnet_kind_t kind = artnet_parse(s_rx, len, &pkt);
    switch (kind) {
    case ARTNET_DMX: {
        if (pkt.port_address != CONFIG_CUE_ARTNET_PORT_ADDRESS) {
            atomic_fetch_add(&s_other_uni, 1);
            return;
        }
        cue_src_id_t src = {.kind = CUE_SRC_ARTNET};
        memcpy(src.id, &from->sin_addr.s_addr, 4);
        if (shared_net_frame(&src, pkt.slots, pkt.slot_count, pkt.sequence)) {
            atomic_fetch_add(&s_art_dmx, 1);
        } else {
            atomic_fetch_add(&s_art_rej, 1);
        }
        return;
    }
    case ARTNET_POLL: {
        if (!artnet_poll_wants_reply(&pkt, CONFIG_CUE_ARTNET_PORT_ADDRESS) || from->sin_addr.s_addr == 0) {
            return;
        }
        uint32_t ip = network_ip();
        cue_src_kind_t net = shared_net_kind();
        artnet_node_info_t info = {
            .port_address = CONFIG_CUE_ARTNET_PORT_ADDRESS,
            .firmware_version = CUE_FW_VERSION_16,
            /* lwIP keeps addresses in network byte order: first byte is most significant. */
            .ip_from_dhcp = ip != 0 && ((const uint8_t *)&ip)[0] != 169,
            .output_active = net != CUE_SRC_NONE && shared_owner() == CUE_OWNER_NETWORK,
            .output_is_sacn = net == CUE_SRC_SACN,
            .reply_count = s_reply_count,
            .short_name = "Cue DMX",
            .long_name = "Cue Control DMX dongle (" BOARD_NAME ")",
        };
        memcpy(info.ip, &ip, 4);
        memcpy(info.mac, s_mac, 6);
        size_t n = artnet_build_poll_reply(&info, s_reply, sizeof(s_reply));
        if (n == 0) {
            ESP_LOGE(TAG, "artnet_build_poll_reply failed");
            return;
        }
        /* Art-Net 4: ArtPollReply is unicast to the controller, port 0x1936. */
        struct sockaddr_in to = *from;
        to.sin_port = htons(ARTNET_UDP_PORT);
        ssize_t sent = sendto(fd, s_reply, n, 0, (struct sockaddr *)&to, sizeof(to));
        if (sent != (ssize_t)n) {
            ESP_LOGW(TAG, "ArtPollReply sendto: %d (errno %d)", (int)sent, errno);
            return;
        }
        s_reply_count = (uint16_t)((s_reply_count + 1u) % 10000u);
        atomic_fetch_add(&s_art_polls, 1);
        return;
    }
    case ARTNET_IGNORED:
        return;
    case ARTNET_INVALID:
        atomic_fetch_add(&s_art_invalid, 1);
        return;
    }
}

static void handle_sacn(size_t len)
{
    sacn_packet_t pkt;
    sacn_kind_t kind = sacn_parse(s_rx, len, &pkt);
    if (kind == SACN_INVALID) {
        atomic_fetch_add(&s_sacn_invalid, 1);
        return;
    }
    if (kind == SACN_IGNORED) {
        return;
    }
    if (pkt.universe != CONFIG_CUE_SACN_UNIVERSE) {
        atomic_fetch_add(&s_other_uni, 1);
        return;
    }
    cue_src_id_t src = {.kind = CUE_SRC_SACN};
    memcpy(src.id, pkt.cid, 16);
    if (kind == SACN_TERMINATED) {
        if (shared_net_terminate(&src)) {
            atomic_fetch_add(&s_sacn_term, 1);
            ESP_LOGI(TAG, "sACN source terminated its stream; holding last look");
        }
        return;
    }
    if (shared_net_frame(&src, pkt.slots, pkt.slot_count, pkt.sequence)) {
        atomic_fetch_add(&s_sacn_data, 1);
    } else {
        atomic_fetch_add(&s_sacn_rej, 1);
    }
}

/* Receives one datagram; returns its length, 0 to skip it, -1 on socket error. */
static int receive(int fd, struct sockaddr_in *from)
{
    socklen_t from_len = sizeof(*from);
    ssize_t n = recvfrom(fd, s_rx, sizeof(s_rx), 0, (struct sockaddr *)from, &from_len);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
            return 0;
        }
        ESP_LOGE(TAG, "recvfrom: errno %d", errno);
        return -1;
    }
    if ((size_t)n >= sizeof(s_rx) || from_len < (socklen_t)sizeof(struct sockaddr_in) ||
        from->sin_family != AF_INET) {
        return 0; /* oversize (possibly truncated) or not IPv4 */
    }
    return (int)n;
}

static void net_task(void *arg)
{
    (void)arg;
    const uint32_t group = sacn_multicast_group(CONFIG_CUE_SACN_UNIVERSE);
    int art = -1;
    int sacn = -1;
    cue_backoff_t art_retry = {0};
    cue_backoff_t sacn_retry = {0};
    bool joined = false;
    uint32_t joined_ip = 0;
    TickType_t last_check = 0;

    for (;;) {
        ensure_udp(&art, ARTNET_UDP_PORT, &art_retry);
        if (sacn < 0) {
            joined = false;
            ensure_udp(&sacn, SACN_UDP_PORT, &sacn_retry);
        }

        /* (Re)join the sACN group when first opened and whenever the address
         * changes (DHCP lease, link-local fallback). */
        TickType_t now = xTaskGetTickCount();
        if (sacn >= 0 && (now - last_check) >= pdMS_TO_TICKS(1000)) {
            last_check = now;
            uint32_t ip = network_ip();
            if (!joined || ip != joined_ip) {
                if (joined && !set_membership(sacn, group, false)) {
                    ESP_LOGW(TAG, "IP_DROP_MEMBERSHIP: errno %d", errno);
                }
                joined = set_membership(sacn, group, true);
                if (joined) {
                    joined_ip = ip;
                    ESP_LOGI(TAG, "joined sACN group 239.255.%u.%u (universe %u)", (unsigned)((group >> 8) & 0xFF),
                             (unsigned)(group & 0xFF), (unsigned)CONFIG_CUE_SACN_UNIVERSE);
                } else {
                    ESP_LOGW(TAG, "IP_ADD_MEMBERSHIP: errno %d, retrying", errno);
                }
            }
        }

        if (art < 0 && sacn < 0) {
            vTaskDelay(pdMS_TO_TICKS(250)); /* nothing to select on; wait for the retry */
            continue;
        }
        fd_set rfds;
        FD_ZERO(&rfds);
        int maxfd = -1;
        if (art >= 0) {
            FD_SET(art, &rfds);
            maxfd = art;
        }
        if (sacn >= 0) {
            FD_SET(sacn, &rfds);
            if (sacn > maxfd) {
                maxfd = sacn;
            }
        }
        struct timeval tv = {.tv_sec = 0, .tv_usec = 250 * 1000};
        int r = select(maxfd + 1, &rfds, NULL, NULL, &tv);
        if (r < 0) {
            if (errno == EINTR) {
                continue;
            }
            ESP_LOGE(TAG, "select: errno %d; reopening sockets", errno);
            close_socket(&art);
            close_socket(&sacn);
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }
        struct sockaddr_in from;
        if (art >= 0 && FD_ISSET(art, &rfds)) {
            int n = receive(art, &from);
            if (n < 0) {
                close_socket(&art);
            } else if (n > 0) {
                handle_artnet(art, (size_t)n, &from);
            }
        }
        if (sacn >= 0 && FD_ISSET(sacn, &rfds)) {
            int n = receive(sacn, &from);
            if (n < 0) {
                close_socket(&sacn);
            } else if (n > 0) {
                handle_sacn((size_t)n);
            }
        }
    }
}

esp_err_t network_start(const uint8_t mac[6])
{
    memcpy(s_mac, mac, 6);
    ESP_RETURN_ON_ERROR(ethernet_init(), TAG, "ethernet init");
    BaseType_t ok = xTaskCreatePinnedToCore(net_task, "net_rx", 6144, NULL, 5, NULL, 0);
    if (ok != pdPASS) {
        ESP_LOGE(TAG, "cannot create network task");
        return ESP_ERR_NO_MEM;
    }
    ESP_LOGI(TAG, "Art-Net port-address %u on UDP %u, sACN universe %u on UDP %u",
             (unsigned)CONFIG_CUE_ARTNET_PORT_ADDRESS, (unsigned)ARTNET_UDP_PORT, (unsigned)CONFIG_CUE_SACN_UNIVERSE,
             (unsigned)SACN_UDP_PORT);
    return ESP_OK;
}
