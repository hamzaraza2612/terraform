#!/usr/bin/env python3
"""Fetch real list prices from each cloud's official price source.

Writes one JSON file that the Bunyaad app loads. Only the standard library is used.

    python3 pricing/sync.py --out data/prices.json            # all clouds
    python3 pricing/sync.py --out data/prices.json --only azure,oci

Sources (public list prices, pay-as-you-go, USD):
    aws    AWS Price List Query API (GetProducts)  needs AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (any account, read-only "pricing:GetProducts")
    azure  Azure Retail Prices API                 no key
    gcp    Cloud Billing Catalog API               needs GCP_API_KEY
    oci    OCI public price list API               no key
    do     DigitalOcean API /v2/sizes              needs DO_TOKEN (read scope); other DO prices have no API and stay at list values

A cloud without credentials is skipped and reported; the app then keeps its bundled list prices for it.
"""
import argparse, datetime, hashlib, hmac, json, os, re, sys, time, urllib.parse, urllib.request
from pathlib import Path

HOURS = 730
UA = {"User-Agent": "bunyaad-pricing/1.0"}
SOURCES = {
    "aws": "AWS Price List Query API",
    "azure": "Azure Retail Prices API",
    "gcp": "Google Cloud Billing Catalog API",
    "oci": "Oracle Cloud price list API",
    "do": "DigitalOcean API (sizes)",
}
class Miss(Exception):
    pass


def http_json(url, data=None, headers=None, method=None, timeout=60):
    req = urllib.request.Request(url, data=data, headers={**UA, **(headers or {})}, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def rx(pattern, value):
    return re.search(pattern, value or "", re.I) is not None


# ---------------------------------------------------------------- AWS
class AWS:
    host = "api.pricing.us-east-1.amazonaws.com"

    def __init__(self, region, fetch=None):
        self.key = os.environ.get("AWS_ACCESS_KEY_ID")
        self.secret = os.environ.get("AWS_SECRET_ACCESS_KEY")
        self.token = os.environ.get("AWS_SESSION_TOKEN")
        rel = os.environ.get("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
        if fetch is None and not self.key and rel:  # running on ECS: use the task role
            c = http_json("http://169.254.170.2" + rel, timeout=5)
            self.key, self.secret, self.token = c["AccessKeyId"], c["SecretAccessKey"], c.get("Token")
        self.region = region
        self.fetch = fetch or self._call
        if fetch is None and not (self.key and self.secret):
            raise Miss("set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (an IAM user with pricing:GetProducts is enough)")
        self.cache = {}

    def _sign(self, body):
        t = datetime.datetime.now(datetime.timezone.utc)
        amz, day = t.strftime("%Y%m%dT%H%M%SZ"), t.strftime("%Y%m%d")
        target = "AWSPriceListService.GetProducts"
        hdr = {"content-type": "application/x-amz-json-1.1", "host": self.host, "x-amz-date": amz, "x-amz-target": target}
        if self.token:
            hdr["x-amz-security-token"] = self.token
        names = sorted(hdr)
        canon = "POST\n/\n\n" + "".join(f"{k}:{hdr[k]}\n" for k in names) + "\n" + ";".join(names) + "\n" + hashlib.sha256(body).hexdigest()
        scope = f"{day}/us-east-1/pricing/aws4_request"
        sts = "AWS4-HMAC-SHA256\n" + amz + "\n" + scope + "\n" + hashlib.sha256(canon.encode()).hexdigest()
        k = ("AWS4" + self.secret).encode()
        for part in (day, "us-east-1", "pricing", "aws4_request"):
            k = hmac.new(k, part.encode(), hashlib.sha256).digest()
        sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
        hdr["Authorization"] = f"AWS4-HMAC-SHA256 Credential={self.key}/{scope}, SignedHeaders={';'.join(names)}, Signature={sig}"
        return hdr

    def _call(self, payload):
        body = json.dumps(payload).encode()
        return http_json(f"https://{self.host}/", data=body, headers=self._sign(body), method="POST")

    def products(self, svc, filters, glob):
        f = dict(filters)
        if not glob:
            f["regionCode"] = self.region
        key = json.dumps([svc, f], sort_keys=True)
        if key in self.cache:
            return self.cache[key]
        out, token = [], None
        while True:
            p = {"ServiceCode": svc, "FormatVersion": "aws_v1", "MaxResults": 100,
                 "Filters": [{"Type": "TERM_MATCH", "Field": k, "Value": v} for k, v in f.items()]}
            if token:
                p["NextToken"] = token
            r = self.fetch(p)
            out += [json.loads(x) if isinstance(x, str) else x for x in r.get("PriceList", [])]
            token = r.get("NextToken")
            if not token or len(out) > 2000:
                break
        self.cache[key] = out
        return out

    def unit(self, q):
        prods = self.products(q["svc"], q.get("f", {}), q.get("global"))
        found = []
        for p in prods:
            attrs = p.get("product", {}).get("attributes", {})
            if any(not rx(v, attrs.get(k)) for k, v in q.get("match", {}).items()):
                continue
            for term in p.get("terms", {}).get("OnDemand", {}).values():
                dims = list(term.get("priceDimensions", {}).values())
                dims.sort(key=lambda d: float(d.get("beginRange", "0") or 0))
                for d in dims[:1]:
                    usd = float(d.get("pricePerUnit", {}).get("USD", "nan"))
                    if usd == usd:
                        found.append((usd, d.get("unit", ""), p.get("product", {}).get("sku", ""), d.get("description", "")))
        return pick(found, q)


# ---------------------------------------------------------------- Azure
class Azure:
    base = "https://prices.azure.com/api/retail/prices"

    def __init__(self, region, fetch=None):
        self.region, self.fetch, self.cache = region, fetch or http_json, {}

    def items(self, flt):
        flt = f"{flt} and armRegionName eq '{self.region}' and priceType eq 'Consumption'"
        if flt in self.cache:
            return self.cache[flt]
        url, out = self.base + "?" + urllib.parse.urlencode({"$filter": flt}), []
        while url and len(out) < 3000:
            r = self.fetch(url)
            out += r.get("Items", [])
            url = r.get("NextPageLink")
        self.cache[flt] = out
        return out

    def unit(self, q):
        found = []
        for it in self.items(q["filter"]):
            if any(rx(v, it.get(k)) for k, v in q.get("exclude", {}).items()):
                continue
            if any(not rx(v, it.get(k)) for k, v in q.get("match", {}).items()):
                continue
            if float(it.get("tierMinimumUnits", 0) or 0) > 0:
                continue
            found.append((float(it["retailPrice"]), it.get("unitOfMeasure", ""), it.get("skuId", ""), f'{it.get("productName")} / {it.get("meterName")}'))
        return pick(found, q)


# ---------------------------------------------------------------- GCP
class GCP:
    base = "https://cloudbilling.googleapis.com/v1"

    def __init__(self, region, fetch=None):
        self.apikey = os.environ.get("GCP_API_KEY")
        if fetch is None and not self.apikey:
            raise Miss("set GCP_API_KEY (an API key with the Cloud Billing API enabled)")
        self.region, self.fetch, self.svcs, self.skus = region, fetch or http_json, None, {}

    def _get(self, path, **params):
        params = {**params, "key": self.apikey or ""}
        return self.fetch(f"{self.base}/{path}?{urllib.parse.urlencode(params)}")

    def sku_list(self, name):
        if self.svcs is None:
            self.svcs, tok = {}, None
            while True:
                r = self._get("services", **({"pageToken": tok} if tok else {}))
                for s in r.get("services", []):
                    self.svcs[s["displayName"]] = s["serviceId"]
                tok = r.get("nextPageToken")
                if not tok:
                    break
        if name not in self.svcs:
            raise Miss(f"service '{name}' not in catalog")
        sid = self.svcs[name]
        if sid not in self.skus:
            out, tok = [], None
            while True:
                r = self._get(f"services/{sid}/skus", currencyCode="USD", pageSize=5000, **({"pageToken": tok} if tok else {}))
                out += r.get("skus", [])
                tok = r.get("nextPageToken")
                if not tok:
                    break
            self.skus[sid] = out
        return self.skus[sid]

    def unit(self, q):
        found = []
        for s in self.sku_list(q["svc"]):
            if not rx(q["desc"], s.get("description")):
                continue
            if s.get("category", {}).get("usageType", "OnDemand") != "OnDemand":
                continue
            regs = s.get("serviceRegions", [])
            if not q.get("anyRegion") and self.region not in regs and "global" not in regs:
                continue
            for pi in s.get("pricingInfo", [])[:1]:
                ex = pi.get("pricingExpression", {})
                rates = ex.get("tieredRates", [])
                paid = [t for t in rates if money(t.get("unitPrice", {})) > 0] or rates
                if paid:
                    found.append((money(paid[0]["unitPrice"]), ex.get("usageUnit", ""), s.get("skuId", ""), s.get("description", "")))
        return pick(found, q)


def money(m):
    return int(m.get("units", 0) or 0) + (m.get("nanos", 0) or 0) / 1e9


# ---------------------------------------------------------------- OCI
class OCI:
    url = "https://apexapps.oracle.com/pls/apex/cetools/api/v1/products/?currencyCode=USD"

    def __init__(self, region, fetch=None):
        self.fetch, self.items = fetch or http_json, None

    def unit(self, q):
        if self.items is None:
            self.items = self.fetch(self.url).get("items", [])
        found = []
        for it in self.items:
            if not rx(q["name"], it.get("displayName")):
                continue
            for loc in it.get("currencyCodeLocalizations", []):
                if loc.get("currencyCode") != "USD":
                    continue
                prices = [p for p in loc.get("prices", []) if p.get("model") == "PAY_AS_YOU_GO"]
                paid = [p for p in prices if float(p.get("value", 0) or 0) > 0] or prices
                if paid:
                    found.append((float(paid[0]["value"]), it.get("metricName", ""), it.get("partNumber", ""), it.get("displayName", "")))
        return pick(found, q)


# ---------------------------------------------------------------- DigitalOcean
class DO:
    def __init__(self, region, fetch=None):
        self.token = os.environ.get("DO_TOKEN")
        if fetch is None and not self.token:
            raise Miss("set DO_TOKEN (a read-only DigitalOcean API token)")
        self.fetch, self.sizes = fetch or (lambda u: http_json(u, headers={"Authorization": f"Bearer {self.token}"})), None

    def unit(self, q):
        if self.sizes is None:
            self.sizes = {s["slug"]: s for s in self.fetch("https://api.digitalocean.com/v2/sizes?per_page=200").get("sizes", [])}
        s = self.sizes.get(q["size"])
        if not s:
            raise Miss(f"size {q['size']} not offered")
        return {"unit": float(s["price_monthly"]), "label": "per month", "sku": s["slug"], "desc": s.get("description", s["slug"]), "qty": 1}


def pick(found, q):
    if not found:
        raise Miss("no SKU matched")
    vals = sorted({round(f[0], 6) for f in found})
    best = min(found, key=lambda f: f[0])
    r = {"unit": best[0], "label": best[1], "sku": best[2], "desc": best[3], "qty": q.get("qty", HOURS)}
    if len(vals) > 1:
        r["note_multi"] = f"{len(found)} SKUs matched ({vals[0]}..{vals[-1]}); lowest used"
    return r


CLIENTS = {"aws": AWS, "azure": Azure, "gcp": GCP, "oci": OCI, "do": DO}


def resolve(client, q, done):
    """Return (monthly_usd, detail) for one spec entry."""
    if "ref" in q:
        if q["ref"] not in done:
            raise Miss(f"depends on {q['ref']}, which was not priced")
        return done[q["ref"]][0], {"ref": q["ref"]}
    parts = q["sum"] if "sum" in q else [q]
    total, details = 0.0, []
    for p in parts:
        u = client.unit(p)
        total += u["unit"] * u["qty"]
        details.append(u)
    d = {"parts": details}
    if q.get("note"):
        d["note"] = q["note"]
    return round(total, 4), d


def sync_region(cloud, region, spec, fetch=None, log=print):
    client = CLIENTS[cloud](region, fetch=fetch)
    prices, detail, misses, done = {}, {}, [], {}
    # refs last, so the entries they point to are priced first
    jobs = []
    for typ, ent in spec.items():
        if "m" in ent:
            jobs += [(typ, "m", size, q) for size, q in ent["m"].items()]
        for kind in ("f", "per"):
            if kind in ent:
                jobs.append((typ, kind, "_", ent[kind]))
    jobs.sort(key=lambda j: "ref" in j[3])
    for typ, kind, size, q in jobs:
        key = f"{typ}|{size}"
        try:
            usd, d = resolve(client, q, done)
        except Miss as e:
            misses.append(f"{key}: {e}")
            continue
        except Exception as e:  # network or API error: keep going
            misses.append(f"{key}: {type(e).__name__}: {e}")
            continue
        done[key] = (usd, d)
        slot = prices.setdefault(typ, {})
        if kind == "m":
            slot.setdefault("m", {})[size] = usd
        else:
            slot[kind] = usd
        detail[key] = d
    log(f"  {cloud}/{region}: {len(done)} priced, {len(misses)} missed")
    return prices, detail, misses


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="data/prices.json")
    ap.add_argument("--catalog", default=str(Path(__file__).with_name("catalog.json")))
    ap.add_argument("--only", default="", help="comma list of clouds, e.g. azure,oci")
    a = ap.parse_args(argv)
    cat = json.loads(Path(a.catalog).read_text())
    regions = cat["regions"]
    for item in filter(None, os.environ.get("PRICING_REGIONS", "").split(";")):
        c, _, rs = item.partition("=")  # e.g. aws=us-east-1,eu-west-1;azure=eastus
        regions[c.strip()] = [r.strip() for r in rs.split(",") if r.strip()]
    only = {c for c in a.only.split(",") if c}
    out_path = Path(a.out)
    old = json.loads(out_path.read_text()) if out_path.exists() else {}
    res = {"version": 1, "currency": "USD", "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
           "clouds": {}, "prices": {}, "detail": {}}
    print(f"Bunyaad price sync -> {out_path}")
    for cloud in CLIENTS:
        if only and cloud not in only:
            if cloud in old.get("clouds", {}):  # keep earlier results for skipped clouds
                for k in ("clouds", "prices", "detail"):
                    res[k][cloud] = old[k][cloud]
            continue
        info = {"source": SOURCES[cloud], "regions": {}, "error": None}
        res["prices"][cloud], res["detail"][cloud] = {}, {}
        for region in regions.get(cloud, []):
            t0 = time.time()
            try:
                p, d, miss = sync_region(cloud, region, cat[cloud])
            except Miss as e:
                info["error"] = str(e)
                print(f"  {cloud}: skipped, {e}")
                break
            res["prices"][cloud][region], res["detail"][cloud][region] = p, d
            info["regions"][region] = {"priced": len(d), "missed": miss, "fetched_at": res["generated_at"], "seconds": round(time.time() - t0, 1)}
        if info["error"] and cloud in old.get("clouds", {}) and old["prices"].get(cloud):
            # no credentials now, but an earlier run worked: keep it and say how old it is
            for k in ("prices", "detail"):
                res[k][cloud] = old[k][cloud]
            info["regions"] = old["clouds"][cloud].get("regions", {})
            info["stale"] = True
        res["clouds"][cloud] = info
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(res, indent=1))
    tmp.replace(out_path)
    ok = sum(r["priced"] for c in res["clouds"].values() for r in c["regions"].values())
    print(f"done: {ok} prices written")
    return 0


if __name__ == "__main__":
    sys.exit(main())
