#!/usr/bin/env bash
# Creates the Azure side of Windows signing. Two steps, with Microsoft's identity check between them:
#   windows-signing-azure.sh account --subscription <id>
#   windows-signing-azure.sh signer  --subscription <id> --identity <identity validation id>
# Options: --name <signing account name, unique in all of Azure>   --location <Azure region>
# Each step lists what it will do and asks first. Running a step again skips what exists.
#
# It keeps its own Azure login, apart from any other `az` login on this computer.
set -euo pipefail

export AZURE_CONFIG_DIR="$HOME/.azure-comfyui-mcp"
unset AZURE_EXTENSION_DIR
REPO=artokun/comfyui-mcp
ENVIRONMENT=desktop-release # only allows desktop-v* tags
GROUP=comfyui-mcp-signing
PROFILE=comfyui-mcp-desktop
APP=comfyui-mcp-desktop-signing
account=comfyui-mcp-signing
location=eastus
subscription="" identity=""

stop() { echo "$*" >&2; exit 1; }
usage() { sed -n '2,8s/^# \{0,1\}//p' "$0" >&2; exit 2; }

step="${1:-}"
case "$step" in account | signer) shift ;; *) usage ;; esac
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --subscription) subscription="$2" ;;
    --identity) identity="$2" ;;
    --name) account="$2" ;;
    --location) location="$2" ;;
    *) usage ;;
  esac
  shift 2
done
uuid='^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
[[ "$subscription" =~ $uuid ]] || stop "Give the subscription ID: --subscription <id>"
[ "$step" = account ] || [[ "$identity" =~ $uuid ]] || stop "Give the ID of the finished identity validation: --identity <id>"

command -v az >/dev/null || stop "Install the Azure CLI first: brew install azure-cli"
if [ -e "$AZURE_CONFIG_DIR" ] && [ "$AZURE_CONFIG_DIR" -ef "$HOME/.azure" ]; then
  stop "$AZURE_CONFIG_DIR points to your normal Azure login. Remove that link first."
fi
login="AZURE_CONFIG_DIR=\"$AZURE_CONFIG_DIR\" az login"
current="$(az account show --query id --output tsv 2>/dev/null)" || stop "Log in for this project first:
  $login"
# Compared without case, and never printed: the wrong one may belong to someone's work.
[ "$(tr 'A-F' 'a-f' <<<"$current")" = "$(tr 'A-F' 'a-f' <<<"$subscription")" ] || stop "The login in $AZURE_CONFIG_DIR uses another subscription. Nothing was changed.
Log in with the right account, then choose the subscription:
  $login
  AZURE_CONFIG_DIR=\"$AZURE_CONFIG_DIR\" az account set --subscription $subscription"

azs() { az "$@" --subscription "$subscription"; }
scope="/subscriptions/$subscription/resourceGroups/$GROUP/providers/Microsoft.CodeSigning/codeSigningAccounts/$account"
confirm() {
  local answer=""
  read -r -p "Type yes to do this in subscription $subscription: " answer || true
  [ "$answer" = yes ] || stop "Nothing was changed."
}
extension() { az extension add --name artifact-signing --version 1.0.0 --allow-preview true --yes --only-show-errors; }
# assign <role> <object id> <User|ServicePrincipal> <scope>
assign() {
  azs role assignment create --role "$1" --assignee-object-id "$2" --assignee-principal-type "$3" --scope "$4" --output none
}

if [ "$step" = account ]; then
  cat <<PLAN
This will:
  1. Install Microsoft's artifact-signing extension for this login only.
  2. Turn on Microsoft.CodeSigning in the subscription.
  3. Create the resource group $GROUP in $location.
  4. Create the signing account $account, plan Basic. THIS COSTS MONEY every month from now on,
     also while Microsoft checks your identity. The price: https://azure.microsoft.com/pricing/details/artifact-signing/
  5. Give you the role Artifact Signing Identity Verifier on that account.
PLAN
  confirm
  extension
  azs provider register --namespace Microsoft.CodeSigning --wait
  azs group create --name "$GROUP" --location "$location" --output none
  if [ -z "$(azs artifact-signing list --resource-group "$GROUP" --query "[?name=='$account'].name" --output tsv)" ]; then
    free="$(azs artifact-signing check-name-availability --type Microsoft.CodeSigning/codeSigningAccounts --name "$account" --query nameAvailable --output tsv)"
    [ "$free" = true ] || stop "The name $account is taken. Choose another with --name, and use it in both steps."
    azs artifact-signing create --name "$account" --resource-group "$GROUP" --location "$location" --sku Basic --output none
  fi
  me="$(az ad signed-in-user show --query id --output tsv)"
  assign "Artifact Signing Identity Verifier" "$me" User "$scope"
  cat <<NEXT

Done. Now verify your identity in the Azure portal. The command line can't do this part.
  1. Open the signing account $account, then Identity validations.
  2. Choose Individual, then New identity, then Public. If the button is grey, wait a few minutes for the role.
  3. Your name and address come from the billing account and must match your government ID.
Microsoft says this takes 1 to 30 business days. When its status is Completed, copy its ID and run:
  $0 signer --subscription $subscription --name $account --identity <id>
NEXT
  exit 0
fi

subject="repo:$REPO:environment:$ENVIRONMENT"
cat <<PLAN
This will:
  1. Create the certificate profile $PROFILE in $account, type Public Trust, for identity $identity.
     The certificate shows your name, city, state and country to everyone. It leaves out street and postal code.
  2. Create the Entra app $APP, with no password or key.
  3. Let GitHub log in as that app, only from $subject.
  4. Give the app the role Artifact Signing Certificate Profile Signer on that one profile.
PLAN
confirm
extension
endpoint="$(azs artifact-signing show --name "$account" --resource-group "$GROUP" --query accountUri --output tsv)"
[ -n "$endpoint" ] || stop "Azure gave no address for the signing account $account."

if [ -z "$(azs artifact-signing certificate-profile list --account-name "$account" --resource-group "$GROUP" --query "[?name=='$PROFILE'].name" --output tsv)" ]; then
  azs artifact-signing certificate-profile create --name "$PROFILE" --account-name "$account" --resource-group "$GROUP" \
    --profile-type PublicTrust --identity-validation-id "$identity" \
    --include-street-address false --include-postal-code false --output none
fi

client="$(az ad app list --filter "displayName eq '$APP'" --query "[].appId" --output tsv)"
[ "$(wc -w <<<"$client")" -le 1 ] || stop "There is more than one Entra app called $APP. Delete the extra ones first."
[ -n "$client" ] || client="$(az ad app create --display-name "$APP" --sign-in-audience AzureADMyOrg --query appId --output tsv)"
principal="$(az ad sp list --filter "appId eq '$client'" --query "[].id" --output tsv)"
[ -n "$principal" ] || principal="$(az ad sp create --id "$client" --query id --output tsv)"
if [ -z "$(az ad app federated-credential list --id "$client" --query "[?subject=='$subject'].id" --output tsv)" ]; then
  az ad app federated-credential create --id "$client" --output none --parameters "{
    \"name\": \"github-$ENVIRONMENT\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"$subject\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }"
fi
assign "Artifact Signing Certificate Profile Signer" "$principal" ServicePrincipal "$scope/certificateProfiles/$PROFILE"

tenant="$(az account show --query tenantId --output tsv)"
cat <<NEXT

Done. The endpoint $endpoint, the account and the profile must match
the ones in .github/workflows/desktop.yml.

Now give GitHub the three IDs. They are no passwords. They are stored as secrets only
so that they stay out of the public build logs.
  gh secret set AZURE_TENANT_ID --repo $REPO --env $ENVIRONMENT --body $tenant
  gh secret set AZURE_CLIENT_ID --repo $REPO --env $ENVIRONMENT --body $client
  gh secret set AZURE_SUBSCRIPTION_ID --repo $REPO --env $ENVIRONMENT --body $subscription
Then test with a desktop-v<version>-rc<number> tag, which publishes nothing.
NEXT
