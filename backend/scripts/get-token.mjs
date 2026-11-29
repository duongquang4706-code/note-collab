/**
 * In ra JSON token cua mot user test de bom vao sessionStorage khi test UI.
 * Chay: node backend/scripts/get-token.mjs alice@example.com
 */
const CLIENT_ID = "11etk34q8tetjsfa6r6h4db3bd";
const email = process.argv[2] ?? "alice@example.com";

const res = await fetch("https://cognito-idp.ap-southeast-1.amazonaws.com/", {
  method: "POST",
  headers: {
    "content-type": "application/x-amz-json-1.1",
    "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth",
  },
  body: JSON.stringify({
    AuthFlow: "USER_PASSWORD_AUTH",
    ClientId: CLIENT_ID,
    AuthParameters: { USERNAME: email, PASSWORD: "TestPass123" },
  }),
});

const body = await res.json();
if (!res.ok) {
  console.error(JSON.stringify(body));
  process.exit(1);
}
const r = body.AuthenticationResult;
console.log(
  JSON.stringify({
    idToken: r.IdToken,
    accessToken: r.AccessToken,
    refreshToken: r.RefreshToken,
    expiresAt: Date.now() + r.ExpiresIn * 1000,
  })
);
