{ pkgs }:
{
  role = "reviewer";
  description = "Reviews changed behavior and records patch evidence.";
  runtime = {
    nodejs = pkgs.nodejs_24;
    piSdkVersion = "1.7.0";
  };
}
