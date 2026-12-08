"""Offline tests for pricing/sync.py.

Each cloud client is fed responses shaped like that cloud's documented API, so the
parsing, matching and monthly maths are checked without network access.
Run: python3 tests/test_pricing.py
"""
import json, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pricing"))
import sync  # noqa: E402

CAT = json.loads((ROOT / "pricing" / "catalog.json").read_text())
fails = []


def check(name, cond, info=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  ({info})" if info and not cond else ""))
    if not cond:
        fails.append(name)


# ---------- AWS: GetProducts returns PriceList as JSON strings
def aws_product(sku, attrs, usd, unit="Hrs", begin="0"):
    return json.dumps({"product": {"sku": sku, "attributes": attrs}, "terms": {"OnDemand": {sku + ".T": {
        "priceDimensions": {sku + ".T.D": {"unit": unit, "beginRange": begin, "description": "x", "pricePerUnit": {"USD": str(usd)}}}}}}})


EC2 = {"t3.micro": 0.0104, "t3.small": 0.0208, "t3.medium": 0.0416, "m6i.large": 0.096}
calls = []


def aws_fetch(payload):
    calls.append(payload)
    f = {x["Field"]: x["Value"] for x in payload["Filters"]}
    svc = payload["ServiceCode"]
    if svc == "AmazonEC2" and "instanceType" in f:
        return {"PriceList": [aws_product("S-" + f["instanceType"], {"instanceType": f["instanceType"]}, EC2[f["instanceType"]])]}
    if svc == "AmazonEC2" and f.get("productFamily") == "NAT Gateway":
        return {"PriceList": [aws_product("N1", {"usagetype": "NatGateway-Hours"}, 0.045), aws_product("N2", {"usagetype": "NatGateway-Bytes"}, 0.045, "GB")]}
    if svc == "AmazonS3":  # tiered: first 50 TB at 0.023, page split with NextToken
        if "NextToken" not in payload:
            return {"PriceList": [aws_product("S3", {}, 0.023, "GB-Mo")], "NextToken": "p2"}
        return {"PriceList": []}
    return {"PriceList": []}


p, d, miss = sync.sync_region("aws", "us-east-1", CAT["aws"], fetch=aws_fetch, log=lambda *_: None)
check("aws t3.small monthly = 0.0208 x 730", abs(p["aws_instance"]["m"]["t3.small"] - 15.184) < 1e-6, p.get("aws_instance"))
check("aws NAT picks Hours SKU, not Bytes", abs(p["aws_nat_gateway"]["f"] - 32.85) < 1e-6, p.get("aws_nat_gateway"))
check("aws S3 follows NextToken and uses 100 GB", abs(p["aws_s3_bucket"]["f"] - 2.3) < 1e-6)
check("aws region filter sent", all(any(x["Field"] == "regionCode" and x["Value"] == "us-east-1" for x in c["Filters"]) for c in calls if c["ServiceCode"] != "AmazonRoute53"))
check("aws ref autoscaling = t3.small", p["aws_autoscaling_group"]["per"] == p["aws_instance"]["m"]["t3.small"])
check("aws unmatched reported as miss, not crash", any(m.startswith("aws_lb|_") for m in miss))
check("aws SigV4 signer builds header", "AWS4-HMAC-SHA256 Credential=AK/" in (lambda a: (setattr(a, "key", "AK"), setattr(a, "secret", "SK"), setattr(a, "token", None), a._sign(b"{}")["Authorization"])[3])(sync.AWS("us-east-1", fetch=lambda _: {})))


# ---------- Azure: Retail Prices API, with NextPageLink paging
def az_fetch(url):
    if "Virtual%20Machines" in url or "Virtual+Machines" in url:
        sku = "Standard_B2s" if "B2s" in url else ("Standard_B1s" if "B1s" in url else "Standard_D2s_v5")
        base = {"Standard_B1s": 0.0104, "Standard_B2s": 0.0416, "Standard_D2s_v5": 0.096}[sku]
        items = [
            {"retailPrice": base * 2, "unitOfMeasure": "1 Hour", "skuId": "W", "productName": "Virtual Machines BS Series Windows", "skuName": "B2s", "meterName": "B2s"},
            {"retailPrice": base / 5, "unitOfMeasure": "1 Hour", "skuId": "S", "productName": "Virtual Machines BS Series", "skuName": "B2s Spot", "meterName": "B2s Spot"},
            {"retailPrice": base, "unitOfMeasure": "1 Hour", "skuId": "L", "productName": "Virtual Machines BS Series", "skuName": "B2s", "meterName": "B2s"},
        ]
        if "skip" in url:
            return {"Items": items[2:], "NextPageLink": None}
        return {"Items": items[:2], "NextPageLink": url + "&skip=1"}
    if "Redis" in url:
        return {"Items": [{"retailPrice": 0.022, "unitOfMeasure": "1 Hour", "skuId": "R", "productName": "Azure Redis Cache Basic", "skuName": "C0", "meterName": "C0 Cache"}]}
    return {"Items": []}


p, d, miss = sync.sync_region("azure", "eastus", CAT["azure"], fetch=az_fetch, log=lambda *_: None)
check("azure B2s Linux pay-as-you-go (skips Windows and Spot)", abs(p["azurerm_linux_virtual_machine"]["m"]["Standard_B2s"] - 0.0416 * 730) < 1e-6, p.get("azurerm_linux_virtual_machine"))
check("azure follows NextPageLink", d["azurerm_linux_virtual_machine|Standard_B2s"]["parts"][0]["sku"] == "L")
check("azure AKS ref copies VM price", p["azurerm_kubernetes_cluster"]["m"]["Standard_B2s"] == p["azurerm_linux_virtual_machine"]["m"]["Standard_B2s"])
check("azure redis C0", abs(p["azurerm_redis_cache"]["f"] - 16.06) < 1e-6)


# ---------- GCP: Cloud Billing Catalog API (units + nanos), vCPU + RAM parts
def g(desc, nanos, regions, unit="h", usage="OnDemand"):
    return {"skuId": desc[:6], "description": desc, "category": {"usageType": usage}, "serviceRegions": regions,
            "pricingInfo": [{"pricingExpression": {"usageUnit": unit, "tieredRates": [{"unitPrice": {"units": "0", "nanos": nanos}}]}}]}


def gcp_fetch(url):
    if "/services?" in url:
        return {"services": [{"displayName": "Compute Engine", "serviceId": "6F81-5844-456A"}]}
    return {"skus": [
        g("E2 Instance Core running in Americas", 21811590, ["us-central1"]),
        g("E2 Instance Ram running in Americas", 2923530, ["us-central1"], "GiBy.h"),
        g("Spot Preemptible E2 Instance Core running in Americas", 6543000, ["us-central1"], usage="Preemptible"),
        g("E2 Instance Core running in Belgium", 24000000, ["europe-west1"]),
    ]}


p, d, miss = sync.sync_region("gcp", "us-central1", CAT["gcp"], fetch=gcp_fetch, log=lambda *_: None)
exp = 0.02181159 * 365 + 0.00292353 * 1460
check("gcp e2-small = 0.5 vCPU + 2 GB, us-central1 only", abs(p["google_compute_instance"]["m"]["e2-small"] - round(exp, 4)) < 1e-3, (p.get("google_compute_instance"), exp))
check("gcp unknown service is a miss", any("Cloud SQL" in m for m in miss))


# ---------- OCI: public price list
def oci_fetch(url):
    def it(name, v, metric="OCPU Per Hour"):
        return {"partNumber": name[:5], "displayName": name, "metricName": metric,
                "currencyCodeLocalizations": [{"currencyCode": "USD", "prices": [{"model": "PAY_AS_YOU_GO", "value": v}]}]}
    return {"items": [it("Compute - Standard - E4 - OCPU", 0.025), it("Compute - Standard - E4 - Memory", 0.0015, "Gigabyte Per Hour"),
                      it("Object Storage - Storage", 0.0255, "Gigabyte Storage Capacity Per Month")]}


p, d, miss = sync.sync_region("oci", "us-ashburn-1", CAT["oci"], fetch=oci_fetch, log=lambda *_: None)
check("oci E4 Flex 1 OCPU + 8 GB", abs(p["oci_core_instance"]["m"]["VM.Standard.E4.Flex"] - (0.025 * 730 + 0.0015 * 5840)) < 1e-6)
check("oci object storage 100 GB", abs(p["oci_objectstorage_bucket"]["f"] - 2.55) < 1e-6)
check("oci node pool ref", p["oci_containerengine_node_pool"]["per"] == p["oci_core_instance"]["m"]["VM.Standard.E4.Flex"])


# ---------- DigitalOcean sizes
p, d, miss = sync.sync_region("do", "nyc3", CAT["do"], fetch=lambda u: {"sizes": [{"slug": "s-1vcpu-2gb", "price_monthly": 12.0}, {"slug": "s-2vcpu-4gb", "price_monthly": 24.0}]}, log=lambda *_: None)
check("do droplet price_monthly", p["digitalocean_droplet"]["m"]["s-1vcpu-2gb"] == 12.0)
check("do missing size is a miss", any("s-4vcpu-8gb" in m for m in miss))


# ---------- missing credentials are reported, not fatal
import os, tempfile
for k in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "GCP_API_KEY", "DO_TOKEN"):
    os.environ.pop(k, None)
try:
    sync.AWS("us-east-1")
    check("aws without keys raises Miss", False)
except sync.Miss as e:
    check("aws without keys raises Miss", "AWS_ACCESS_KEY_ID" in str(e))

# ---------- main(): writes a file the app can read; skipped clouds keep earlier data
orig = dict(sync.CLIENTS)
sync.CLIENTS = {"azure": lambda r, fetch=None: sync.Azure(r, fetch=az_fetch), "aws": orig["aws"]}
with tempfile.TemporaryDirectory() as t:
    out = Path(t) / "prices.json"
    sync.main(["--out", str(out)])
    j = json.loads(out.read_text())
    check("main writes azure prices", j["prices"]["azure"]["eastus"]["azurerm_linux_virtual_machine"]["m"]["Standard_B2s"] > 0)
    check("main records aws skipped with reason", "AWS_ACCESS_KEY_ID" in (j["clouds"]["aws"]["error"] or ""))
    sync.main(["--out", str(out), "--only", "aws"])
    j2 = json.loads(out.read_text())
    check("--only keeps other clouds from earlier run", j2["prices"]["azure"] == j["prices"]["azure"])
sync.CLIENTS = orig

print(f"\n{len(fails)} failed")
sys.exit(1 if fails else 0)
