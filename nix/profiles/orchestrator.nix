{ pkgs }:
{
  role = "orchestrator";
  description = "Plans delegated reviews and synthesizes their results.";
  runtime = {
    nodejs = pkgs.nodejs_24;
    piSdkVersion = "1.7.0";
  };
}
