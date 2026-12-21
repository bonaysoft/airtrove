package protocol

//go:generate go run github.com/atombender/go-jsonschema@v0.24.1 -p protocol --only-models --tags json --capitalization ID,URL,URI,OK,IP -o channel.gen.go channel.schema.json
