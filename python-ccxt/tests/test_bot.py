"""Options, redaction, and the ccxt exchange pointed at the Based API. No network."""

import asyncio
import json
import logging

import ccxt
import pytest

from engine import api_code
from grid_bot import TESTNET_URL, Redact, make_exchange, network_of, parse_args

GRID = ["--range-pct", "5", "--order-usdt", "50"]
KEYS = {"BASED_API_KEY": "k" * 64, "BASED_API_SECRET": "s" * 64}


def test_defaults_to_the_testnet_btc_and_a_neutral_grid():
    a = parse_args(["--dry-run", *GRID], env={})
    assert (a.base_url, a.network, a.symbol, a.mode, a.grids, a.leverage, a.id_prefix) == (
        TESTNET_URL, "testnet", "BTC/USDT:USDT", "neutral", 20, 3, "pygrid")
    assert a.api_key is None and a.api_secret is None


def test_keys_come_from_the_environment_only():
    a = parse_args(GRID, env=KEYS)
    assert (a.api_key, a.api_secret) == (KEYS["BASED_API_KEY"], KEYS["BASED_API_SECRET"])
    with pytest.raises(SystemExit):
        parse_args(GRID, env={})  # live without a key
    with pytest.raises(SystemExit):
        parse_args([*GRID, "--api-key", "x"], env=KEYS)  # no such flag


def test_mainnet_needs_allow_mainnet():
    with pytest.raises(SystemExit):
        parse_args(["--base-url", "https://api.based.trade", *GRID], env=KEYS)
    a = parse_args(["--base-url", "https://api.based.trade", "--allow-mainnet", *GRID], env=KEYS)
    assert a.network == "mainnet"
    assert parse_args(["--base-url", "https://api.based.trade", "--dry-run", *GRID], env={}).network == "mainnet"
    assert network_of("http://127.0.0.1:8080") == "local"


@pytest.mark.parametrize(
    "argv",
    [
        ["--dry-run", "--order-usdt", "50"],  # no range
        ["--dry-run", "--range-pct", "5", "--lower", "1", "--upper", "2", "--qty", "1"],  # two ranges
        ["--dry-run", "--range-pct", "5"],  # no size
        ["--dry-run", *GRID, "--qty", "0.001"],  # two sizes
        ["--dry-run", *GRID, "--id-prefix", "no-dashes"],
    ],
)
def test_refuses_incomplete_or_conflicting_options(argv):
    with pytest.raises(SystemExit):
        parse_args(argv, env={})


def test_secrets_signatures_and_listen_keys_never_reach_the_log():
    redact = Redact(["k" * 64, "s" * 64, None])
    record = logging.LogRecord("grid", logging.WARNING, __file__, 1, "%s", (
        f"key {'k' * 64} secret {'s' * 64} "
        "GET https://api-testnet.based.trade/fapi/v1/order?symbol=BTCUSDT&timestamp=1&signature=abc123 "
        "wss://api-testnet.based.trade/private/ws?listenKey=Q1w2E3r4 wss://h/ws/AbCdEfGhIjKlMnOpQrStUvWx",
    ), None)
    redact.filter(record)
    text = record.getMessage()
    for secret in ("k" * 64, "s" * 64, "abc123", "Q1w2E3r4", "AbCdEfGhIjKlMnOpQrStUvWx"):
        assert secret not in text
    assert "signature=***" in text and "listenKey=***" in text


def test_ccxt_points_at_the_based_api():
    async def body():
        ex = make_exchange(TESTNET_URL)
        try:
            assert ex.urls["api"]["fapiPublic"] == f"{TESTNET_URL}/fapi/v1"
            assert ex.urls["api"]["fapiPrivateV2"] == f"{TESTNET_URL}/fapi/v2"
            assert ex.urls["api"]["fapiPrivateV3"] == f"{TESTNET_URL}/fapi/v3"
            # The user data stream: Binance's routed form, which the Based API serves.
            assert ex.get_private_ws_url("linear", "LK") == "wss://api-testnet.based.trade/private/ws?listenKey=LK"
            assert ex.options["fetchCurrencies"] is False
        finally:
            await ex.close()
    asyncio.run(body())


@pytest.mark.parametrize(
    "status, code, cls",
    [
        (400, -2027, ccxt.OperationRejected),  # the leverage cap
        (400, -2019, ccxt.InsufficientFunds),
        (400, -2013, ccxt.OrderNotFound),
        (400, -2011, ccxt.OrderNotFound),
        (400, -5022, ccxt.OrderNotFillable),
        (400, -1015, ccxt.RateLimitExceeded),
        (400, -2015, ccxt.AuthenticationError),
        (429, -1003, ccxt.DDoSProtection),
    ],
)
def test_errors_map_to_ccxt_classes_and_keep_the_api_code(status, code, cls):
    async def body():
        ex = make_exchange(TESTNET_URL)
        try:
            body = json.dumps({"code": code, "msg": "refused"})
            url = ex.urls["api"]["fapiPrivate"] + "/order"
            with pytest.raises(cls) as caught:
                ex.handle_errors(status, "x", url, "POST", {"Retry-After": "7"}, body, json.loads(body), {}, "")
            assert api_code(caught.value) == code
            assert caught.value.retry_after == 7.0
        finally:
            await ex.close()
    asyncio.run(body())


# ---- Networks ----

from grid_bot import MAINNET_URL, ConfigError, resolve_network  # noqa: E402


def test_network_picks_both_hosts_and_the_keys_page():
    a = parse_args(GRID, env=KEYS)
    assert (a.network, a.base_url, a.ws_base, a.keys_page) == (
        "testnet", "https://api-testnet.based.trade", "wss://api-testnet.based.trade", "https://atlas-testnet.based.trade/api-keys")
    # --network mainnet is the opt-in: no --allow-mainnet needed to trade there.
    a = parse_args(["--network", "mainnet", *GRID], env=KEYS)
    assert (a.network, a.base_url, a.ws_base, a.keys_page) == (
        "mainnet", "https://api.based.trade", "wss://api.based.trade", "https://atlas.based.one/api-keys")
    assert parse_args(GRID, env={**KEYS, "BASED_NETWORK": "mainnet"}).base_url == MAINNET_URL
    assert parse_args(["--network", "testnet", *GRID], env={**KEYS, "BASED_NETWORK": "mainnet"}).base_url == TESTNET_URL
    assert parse_args(["--network", "MAINNET", *GRID], env=KEYS).network == "mainnet"
    assert parse_args(["--network", "mainnet", "--yes", *GRID], env=KEYS).yes is True
    assert parse_args(GRID, env=KEYS).yes is False
    for bad in (["--network", "devnet", *GRID], GRID):
        with pytest.raises(SystemExit):
            parse_args(bad, env={**KEYS, "BASED_NETWORK": "devnet"} if bad is GRID else KEYS)


@pytest.mark.parametrize("live", [True, False])
def test_a_base_url_that_contradicts_the_network_is_refused(live):
    with pytest.raises(ConfigError, match="is the mainnet API but --network is testnet"):
        resolve_network("testnet", MAINNET_URL, False, live)
    with pytest.raises(ConfigError, match="is the testnet API but --network is mainnet"):
        resolve_network("mainnet", TESTNET_URL, False, live)
    with pytest.raises(ConfigError, match="isn't the testnet host"):
        resolve_network("testnet", "https://proxy.example", False, live)
    with pytest.raises(SystemExit):
        parse_args(GRID + ([] if live else ["--dry-run"]), env={**KEYS, "BASED_NETWORK": "testnet", "BASED_API_URL": MAINNET_URL})
    # Agreeing is fine; a custom host with --network mainnet is that host, as mainnet; this machine is local.
    assert resolve_network("mainnet", MAINNET_URL + "/", False, live)[:2] == ("mainnet", MAINNET_URL)
    assert resolve_network("mainnet", "https://proxy.example", False, live) == (
        "mainnet", "https://proxy.example", "wss://proxy.example", "https://atlas.based.one/api-keys")
    assert resolve_network(None, "http://127.0.0.1:8080", False, live) == ("local", "http://127.0.0.1:8080", "ws://127.0.0.1:8080", None)


def test_allow_mainnet_is_the_opt_in_for_a_mainnet_base_url_and_only_that():
    with pytest.raises(ConfigError, match=r"real funds\. Pass --network mainnet \(or --allow-mainnet\)"):
        resolve_network(None, MAINNET_URL, False, live=True)
    with pytest.raises(ConfigError, match="not the testnet: trading there uses real funds"):
        resolve_network(None, "https://proxy.example", False, live=True)
    assert resolve_network(None, MAINNET_URL, True, live=True)[0] == "mainnet"
    assert resolve_network(None, MAINNET_URL, False, live=False)[0] == "mainnet"  # a dry run needs no opt-in
    a = parse_args(["--base-url", MAINNET_URL, "--allow-mainnet", *GRID], env=KEYS)
    assert (a.network, a.keys_page) == ("mainnet", "https://atlas.based.one/api-keys")
    # On its own it switches nothing: still the testnet.
    assert parse_args(["--allow-mainnet", *GRID], env=KEYS).base_url == TESTNET_URL


def test_mainnet_user_data_stream_url():
    async def body():
        ex = make_exchange(MAINNET_URL, "wss://api.based.trade")
        try:
            assert ex.urls["api"]["fapiPrivate"] == "https://api.based.trade/fapi/v1"
            assert ex.get_private_ws_url("linear", "LK") == "wss://api.based.trade/private/ws?listenKey=LK"
        finally:
            await ex.close()
    asyncio.run(body())


def test_help_names_the_network_flags_and_both_key_pages(capsys):
    with pytest.raises(SystemExit):
        parse_args(["--help"], env={})
    out = " ".join(capsys.readouterr().out.split())
    for text in ("--network", "--yes", "--allow-mainnet", "https://atlas-testnet.based.trade/api-keys", "https://atlas.based.one/api-keys"):
        assert text in out
